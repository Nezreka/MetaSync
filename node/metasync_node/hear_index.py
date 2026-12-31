"""The landmark index behind Hear: which song has this hash, and where.

The packed postings table had one row per hash, and every new song read,
unpacked and wrote back the rows of all its hashes. With 157 songs nobody
noticed. At 10,000 songs that was ten seconds of work for one more song, and
at 300,000 it would have been minutes: a big library never got done.

Here a song never touches what's already there. New songs wait in memory, 64 of
them become a file, and files of about the same size are merged into a bigger
one now and then. Everything is read and written front to back, which is what a
spinning disk is good at, and each landmark is copied a handful of times in its
life instead of once for every song that comes after it.

A segment is one file, immutable once it's in place:

    blocks       BLOCK hashes each, upwards. in front of a block its hashes and
                 how many entries each has, then those entries, 6 bytes each:
                 the song's number (27 bits) over the landmark's place in it
                 (21 bits, 27 hours)
    fences       the first hash of every block and where it starts. they stay in
                 memory, so a hash is one jump of the disk's head
    a footer

A segment holds the songs from one number to another and no two overlap. A song
that's taken out just stops being counted (its number is never used again), and
the next merge drops its entries. All of it can be made again from the stored
blobs: a segment that's missing or damaged is a reason to rebuild that stretch,
never a loss.
"""
from __future__ import annotations

import os
import struct
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Callable, Iterable, Iterator

import numpy as np

BLOCK = 128                     # hashes per fence
AHEAD = 64 * 1024               # read with a block's list: nearly always all of it
READERS = 16                    # a disk sorts what it's asked at the same time
SMALL = 32 << 20                # a file the system has in memory anyway
OFFSET_BITS = 21
MAX_OFFSET = (1 << OFFSET_BITS) - 1
MAX_SONG = (1 << 27) - 1
MERGE_ENTRIES = 6_000_000       # entries in memory at once while merging
VOTES_AT_ONCE = 8_000_000
SAME_PLACE_HOPS = 4             # a phone hears it a little early or late
PLACE_RIVAL = 0.6               # of the votes the first place has

_DIR = np.dtype([("hash", "<u4"), ("count", "<u4")])
_FENCE = np.dtype([("hash", "<u4"), ("at", "<u8")])
_POST = np.dtype([("low", "<u4"), ("high", "<u2")])
# magic, hashes, fences, entries
_FOOTER = struct.Struct("<8sQQQ")
_MAGIC = b"HEARSEG1"

_readers: ThreadPoolExecutor | None = None


class Stopped(RuntimeError):
    """The store is closing; whatever was being built isn't needed."""


class Damaged(RuntimeError):
    """A segment that can't be read as one."""

    def __init__(self, name: str, why: Any):
        super().__init__(f"{name}: {why}")
        self.name = name


@dataclass(frozen=True)
class Made:
    """A finished segment on disk, not yet known to the store."""
    name: str
    first: int
    last: int
    entries: int
    size: int


def pack(songs: np.ndarray, offsets: np.ndarray) -> np.ndarray:
    """(song number, offset) as one number that sorts by song, then place."""
    return (songs.astype(np.uint64) << np.uint64(OFFSET_BITS)) | offsets.astype(np.uint64)


def _to_disk(entries: np.ndarray) -> np.ndarray:
    out = np.empty(len(entries), dtype=_POST)
    out["low"] = (entries & np.uint64(0xFFFFFFFF)).astype(np.uint32)
    out["high"] = (entries >> np.uint64(32)).astype(np.uint16)
    return out


def _from_disk(raw: np.ndarray) -> np.ndarray:
    return raw["low"].astype(np.uint64) | (raw["high"].astype(np.uint64) << np.uint64(32))


def path_of(folder: Path, name: str) -> Path:
    return folder / f"{name}.seg"


class Writer:
    """One segment being written, hash by hash upwards. It has its name only
    once it's whole and on the disk."""

    def __init__(self, folder: Path, name: str):
        self.folder, self.name = folder, name
        folder.mkdir(parents=True, exist_ok=True)
        self._final = path_of(folder, name)
        self._tmp = self._final.with_name(self._final.name + ".tmp")
        self._file = open(self._tmp, "wb", buffering=1 << 20)
        self._fences: list[tuple[int, int]] = []
        self.hashes = self.entries = self._at = 0
        self._last = -1
        # less than a block, until there's more
        self._rows, self._posts = np.empty(0, _DIR), np.empty(0, _POST)

    def add(self, hashes: np.ndarray, entries: np.ndarray) -> None:
        """More entries, sorted by hash, all of them past the last ones."""
        if not len(hashes):
            return
        if int(hashes[0]) <= self._last:
            raise ValueError("the hashes have to go upwards")
        self._last = int(hashes[-1])
        starts = np.flatnonzero(np.concatenate(([True], hashes[1:] != hashes[:-1])))
        rows = np.empty(len(starts), dtype=_DIR)
        rows["hash"] = hashes[starts]
        rows["count"] = np.diff(np.append(starts, len(hashes)))
        self.hashes += len(rows)
        self.entries += len(hashes)
        rows = np.concatenate((self._rows, rows))
        posts = np.concatenate((self._posts, _to_disk(entries)))
        whole = len(rows) - len(rows) % BLOCK
        used = self._blocks(rows[:whole], posts)
        self._rows, self._posts = rows[whole:].copy(), posts[used:].copy()

    def _blocks(self, rows: np.ndarray, posts: np.ndarray) -> int:
        """How many of the entries went out with these rows."""
        ends = np.cumsum(rows["count"], dtype=np.int64)
        done = 0
        for i in range(0, len(rows), BLOCK):
            part = rows[i:i + BLOCK]
            end = int(ends[i + len(part) - 1])
            self._fences.append((int(part["hash"][0]), self._at))
            self._at += self._file.write(part.tobytes())
            self._at += self._file.write(posts[done:end].tobytes())
            done = end
        return done

    def finish(self, first: int, last: int) -> Made:
        self._blocks(self._rows, self._posts)
        self._file.write(np.array(self._fences, dtype=_FENCE).tobytes())
        self._file.write(_FOOTER.pack(_MAGIC, self.hashes, len(self._fences), self.entries))
        self._file.flush()
        os.fsync(self._file.fileno())
        size = self._file.tell()
        self._file.close()
        os.replace(self._tmp, self._final)
        return Made(self.name, first, last, self.entries, size)

    def drop(self) -> None:
        self._file.close()
        self._tmp.unlink(missing_ok=True)


class Segment:
    """A finished segment, open for reading."""

    def __init__(self, folder: Path, name: str, first: int, last: int):
        self.folder, self.name, self.first, self.last = folder, name, first, last
        self._path = path_of(folder, name)
        self._open: list[BinaryIO] = []     # a handle has one place in the file,
        self._free: list[BinaryIO] = []     # so everybody who reads gets their own
        try:
            with self._handle() as fh:
                self.size = fh.seek(0, os.SEEK_END)
                if self.size < _FOOTER.size:
                    raise Damaged(name, "too short")
            footer = self._bytes(self.size - _FOOTER.size, _FOOTER.size)
            magic, self.hashes, fences, self.entries = _FOOTER.unpack(footer)
            self._end = self.hashes * _DIR.itemsize + self.entries * _POST.itemsize
            if magic != _MAGIC or fences != -(-self.hashes // BLOCK) \
                    or self.size != self._end + fences * _FENCE.itemsize + _FOOTER.size:
                raise Damaged(name, "it isn't whole")
            table = np.frombuffer(self._bytes(self._end, fences * _FENCE.itemsize), _FENCE)
            self.fences = table["hash"].copy()
            self.starts = np.append(table["at"], np.uint64(self._end)).astype(np.int64)
        except BaseException:
            self.close()
            raise

    @contextmanager
    def _handle(self) -> Iterator[BinaryIO]:
        try:
            fh = self._free.pop()
        except IndexError:
            fh = open(self._path, "rb", buffering=0)
            self._open.append(fh)
        yield fh
        self._free.append(fh)

    def _bytes(self, at: int, count: int) -> bytearray:
        out = bytearray(count)
        view, got = memoryview(out), 0
        try:
            with self._handle() as fh:
                fh.seek(at)
                while got < count:
                    more = fh.readinto(view[got:])
                    if not more:
                        raise Damaged(self.name, "it ends too early")
                    got += more
        except OSError as exc:
            raise Damaged(self.name, exc) from exc
        return out

    def close(self) -> None:
        for fh in self._open:
            fh.close()
        self._open, self._free = [], []

    def _rows_of(self, block: int, data: bytearray, at: int = 0) -> np.ndarray:
        return np.frombuffer(data, _DIR, min(BLOCK, self.hashes - block * BLOCK), at)

    def _entries(self, data: bytearray, count: int, at: int) -> np.ndarray:
        """Those, if they can be ours: a number from nowhere has no song."""
        out = _from_disk(np.frombuffer(data, _POST, count, at))
        if len(out) and not (self.first <= int(out.min()) >> OFFSET_BITS
                             and int(out.max()) >> OFFSET_BITS <= self.last):
            raise Damaged(self.name, "songs that aren't in it")
        return out

    def blocks(self, first: int, last: int) -> tuple[np.ndarray, np.ndarray]:
        """(hashes, entries) of these blocks, a hash for every entry."""
        if last <= first:
            return np.empty(0, np.uint32), np.empty(0, np.uint64)
        begin = int(self.starts[first])
        data = self._bytes(begin, int(self.starts[last]) - begin)
        rows, posts = [], []
        for block in range(first, last):
            at, end = int(self.starts[block]) - begin, int(self.starts[block + 1]) - begin
            mine = self._rows_of(block, data, at)
            rows.append(mine)
            posts.append(np.frombuffer(data, _POST, (end - at - mine.nbytes) // _POST.itemsize, at + mine.nbytes))
        table, raw = np.concatenate(rows), np.concatenate(posts)
        if int(table["count"].sum(dtype=np.int64)) != len(raw):
            raise Damaged(self.name, "its lists don't add up")
        return np.repeat(table["hash"], table["count"]), self._entries(raw.tobytes(), len(raw), 0)

    def _in_block(self, block: int, wanted: np.ndarray, which: range) -> list[tuple[int, np.ndarray]]:
        """What this block has for wanted[which], in one read or two."""
        begin, end = int(self.starts[block]), int(self.starts[block + 1])
        data = self._bytes(begin, min(AHEAD, end - begin))
        rows = self._rows_of(block, data)
        ends = rows.nbytes + np.cumsum(rows["count"], dtype=np.int64) * _POST.itemsize
        if int(ends[-1]) != end - begin:
            raise Damaged(self.name, "its lists don't add up")
        out = []
        for i in which:
            at = int(np.searchsorted(rows["hash"], wanted[i]))
            if at == len(rows) or rows["hash"][at] != wanted[i]:
                continue
            upto, count = int(ends[at]), int(rows["count"][at])
            start = upto - count * _POST.itemsize
            if upto <= len(data):
                out.append((i, self._entries(data, count, start)))
            else:
                out.append((i, self._entries(self._bytes(begin + start, upto - start), count, 0)))
        return out

    def find(self, wanted: np.ndarray) -> Iterator[tuple[int, np.ndarray]]:
        """(where in ``wanted``, its entries) for every hash that's here.
        ``wanted`` is sorted, so the disk goes one way."""
        global _readers
        if not self.hashes or not len(wanted):
            return
        block = np.searchsorted(self.fences, wanted, side="right").astype(np.int64) - 1
        edges = np.flatnonzero(np.concatenate(([True], block[1:] != block[:-1]))).tolist()
        jobs = [(int(block[a]), range(a, b)) for a, b in zip(edges, [*edges[1:], len(wanted)]) if block[a] >= 0]
        if self.size <= SMALL:
            for number, which in jobs:
                yield from self._in_block(number, wanted, which)
            return
        if _readers is None:
            _readers = ThreadPoolExecutor(READERS, thread_name_prefix="hear-read")
        for found in list(_readers.map(lambda job: self._in_block(job[0], wanted, job[1]), jobs)):
            yield from found


def build(folder: Path, name: str, songs: Iterable[tuple[int, np.ndarray, np.ndarray]],
          first: int, last: int) -> Made:
    """A segment of these songs (number, hashes, offsets), in memory."""
    hashes, entries = gather(songs)
    writer = Writer(folder, name)
    try:
        writer.add(hashes, entries)
        return writer.finish(first, last)
    except BaseException:
        writer.drop()
        raise


def gather(songs: Iterable[tuple[int, np.ndarray, np.ndarray]]) -> tuple[np.ndarray, np.ndarray]:
    """Every landmark of these songs, sorted by hash, then song, then place."""
    hashes, entries = [], []
    for number, h, o in songs:
        hashes.append(h.astype(np.uint32))
        entries.append(pack(np.full(len(h), number, np.uint64), o))
    if not hashes:
        return np.empty(0, np.uint32), np.empty(0, np.uint64)
    all_h, all_e = np.concatenate(hashes), np.concatenate(entries)
    order = np.lexsort((all_e, all_h))
    return all_h[order], all_e[order]


class _Reading:
    """A segment read from front to back."""

    def __init__(self, part: Segment):
        self.part, self._block = part, 0
        self._hashes, self._entries = np.empty(0, np.uint32), np.empty(0, np.uint64)

    def until(self, cut: int | None) -> tuple[np.ndarray, np.ndarray]:
        """Everything not yet read whose hash is below ``cut`` (None: all)."""
        upto = len(self.part.fences) if cut is None else int(np.searchsorted(self.part.fences, cut, side="left"))
        upto = max(upto, self._block)
        hashes, entries = self.part.blocks(self._block, upto)
        self._block = upto
        hashes = np.concatenate((self._hashes, hashes))
        entries = np.concatenate((self._entries, entries))
        end = len(hashes) if cut is None else int(np.searchsorted(hashes, cut, side="left"))
        self._hashes, self._entries = hashes[end:].copy(), entries[end:].copy()
        return hashes[:end], entries[:end]


def merge(folder: Path, name: str, parts: list[Segment], alive: np.ndarray,
          stop: Callable[[], bool] = lambda: False) -> Made:
    """One segment out of several neighbours, without the songs that are gone.
    A stretch of hashes at a time, so it takes the same memory for any size."""
    writer = Writer(folder, name)
    try:
        reading = [_Reading(p) for p in parts]
        for cut in _cuts(parts):
            if stop():
                raise Stopped()
            hashes, entries = [], []
            for part in reading:
                h, e = part.until(cut)
                keep = alive[(e >> np.uint64(OFFSET_BITS)).astype(np.int64)]
                hashes.append(h[keep])
                entries.append(e[keep])
            all_h, all_e = np.concatenate(hashes), np.concatenate(entries)
            # the parts are in song order, so a stable sort by hash is enough
            order = np.argsort(all_h, kind="stable")
            writer.add(all_h[order], all_e[order])
        return writer.finish(parts[0].first, parts[-1].last)
    except BaseException:
        writer.drop()
        raise


def _cuts(parts: list[Segment]) -> Iterator[int | None]:
    """The hashes to stop before, about MERGE_ENTRIES apart, and None: the end."""
    hashes = np.concatenate([p.fences for p in parts])
    weight = np.concatenate([np.diff(p.starts) for p in parts]) // _POST.itemsize
    order = np.argsort(hashes, kind="stable")
    hashes, total = hashes[order], np.cumsum(weight[order])
    done, last = 0, -1
    for i in range(len(hashes)):
        if total[i] - done >= MERGE_ENTRIES and int(hashes[i]) > last:
            last, done = int(hashes[i]), int(total[i])
            yield last
    yield None


def tally(found: Iterable[tuple[np.ndarray, np.ndarray]],
          alive: np.ndarray) -> tuple[int | None, int, int, int | None]:
    """The offset vote over (entries, the places the query had that hash).

    A vote is for (song, place in the song - place in the query); the real one
    piles them onto one spot. Returns (song, its best, the best of any other,
    where in the song the query began), the first three being the numbers
    hear.vote gives. The acceptance rule is the caller's."""
    keys: list[np.ndarray] = []
    counts: list[np.ndarray] = []
    waiting: list[np.ndarray] = []
    size = 0

    def settle() -> None:
        nonlocal size
        if waiting:
            k, c = np.unique(np.concatenate(waiting), return_counts=True)
            keys.append(k)
            counts.append(c)
            waiting.clear()
            size = 0

    for entries, places in found:
        song = (entries >> np.uint64(OFFSET_BITS)).astype(np.int64)
        keep = alive[song]
        song, at = song[keep], (entries[keep] & np.uint64(MAX_OFFSET)).astype(np.int64)
        for place in places.tolist():
            # 27 bits of song over 34 of difference
            waiting.append((song << 34) + (at - place + (1 << 33)))
            size += len(song)
            if size >= VOTES_AT_ONCE:
                settle()
    settle()
    if not keys or not sum(map(len, keys)):
        return None, 0, 0, None
    if len(keys) == 1:
        key, count = keys[0], counts[0]
    else:
        key, back = np.unique(np.concatenate(keys), return_inverse=True)
        count = np.bincount(back.ravel(), weights=np.concatenate(counts)).astype(np.int64)
    song = key >> 34
    edges = np.flatnonzero(np.concatenate(([True], song[1:] != song[:-1])))
    best = np.maximum.reduceat(count, edges)
    win = int(np.argmax(best))              # the first of several: the lowest number
    top = int(best[win])
    others = np.delete(best, win)
    until = edges[win + 1] if win + 1 < len(edges) else len(song)
    began = _place((key[edges[win]:until] & ((1 << 34) - 1)) - (1 << 33), count[edges[win]:until])
    return int(song[edges[win]]), top, int(others.max()) if len(others) else 0, began


def _place(places: np.ndarray, votes: np.ndarray) -> int | None:
    """Where in its song the query began, in hops. None when a second spot is
    nearly as good: a loop sounds the same every time it comes round, and a
    wrong place is worse than none."""
    first = int(np.argmax(votes))
    elsewhere = votes[np.abs(places - places[first]) > SAME_PLACE_HOPS]
    if len(elsewhere) and int(elsewhere.max()) > int(votes[first]) * PLACE_RIVAL:
        return None
    return int(places[first])
