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

A segment is two files, immutable once they're in place:

    <name>.dir   per distinct hash, sorted: the hash and how many entries it
                 has. Behind them one fence for every BLOCK of those: the first
                 hash and where its entries start, and a footer. The fences stay
                 in memory, so finding a hash is one read.
    <name>.pst   the entries in the same order, 6 bytes each: the song's number
                 (27 bits) over the landmark's place in it (21 bits, 27 hours)

A segment holds the songs from one number to another and no two overlap. A song
that's taken out just stops being counted (its number is never used again), and
the next merge drops its entries. All of it can be made again from the stored
blobs: a segment that's missing or damaged is a reason to rebuild that stretch,
never a loss.
"""
from __future__ import annotations

import os
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable, Iterator

import numpy as np

BLOCK = 128                     # hashes per fence, 1 KB: one read
OFFSET_BITS = 21
MAX_OFFSET = (1 << OFFSET_BITS) - 1
MAX_SONG = (1 << 27) - 1
MERGE_ENTRIES = 6_000_000       # entries in memory at once while merging
VOTES_AT_ONCE = 8_000_000

_DIR = np.dtype([("hash", "<u4"), ("count", "<u4")])
_FENCE = np.dtype([("hash", "<u4"), ("start", "<u8")])
_POST = np.dtype([("low", "<u4"), ("high", "<u2")])
# magic, hashes, fences, entries
_FOOTER = struct.Struct("<8sQQQ")
_MAGIC = b"HEARSEG1"


class Stopped(RuntimeError):
    """The store is closing; whatever was being built isn't needed."""


class Damaged(RuntimeError):
    """A segment that can't be read as one."""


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


def paths(folder: Path, name: str) -> tuple[Path, Path]:
    return folder / f"{name}.dir", folder / f"{name}.pst"


class Writer:
    """One segment being written, hash by hash upwards. It has its name only
    once it's whole and on the disk."""

    def __init__(self, folder: Path, name: str):
        self.folder, self.name = folder, name
        folder.mkdir(parents=True, exist_ok=True)
        self._final = paths(folder, name)
        self._tmp = tuple(p.with_name(p.name + ".tmp") for p in self._final)
        self._dir = open(self._tmp[0], "wb", buffering=1 << 20)
        self._pst = open(self._tmp[1], "wb", buffering=1 << 20)
        self._fences: list[np.ndarray] = []
        self.hashes = self.entries = 0
        self._last = -1

    def add(self, hashes: np.ndarray, entries: np.ndarray) -> None:
        """More entries, sorted by hash, all of them past the last ones."""
        if not len(hashes):
            return
        starts = np.flatnonzero(np.concatenate(([True], hashes[1:] != hashes[:-1])))
        if int(hashes[0]) <= self._last:
            raise ValueError("the hashes have to go upwards")
        self._last = int(hashes[-1])
        rows = np.empty(len(starts), dtype=_DIR)
        rows["hash"] = hashes[starts]
        rows["count"] = np.diff(np.append(starts, len(hashes)))
        first = -self.hashes % BLOCK
        fences = np.empty(len(range(first, len(starts), BLOCK)), dtype=_FENCE)
        fences["hash"] = rows["hash"][first::BLOCK]
        fences["start"] = starts[first::BLOCK] + self.entries
        self._fences.append(fences)
        self._dir.write(rows.tobytes())
        self._pst.write(_to_disk(entries).tobytes())
        self.hashes += len(rows)
        self.entries += len(hashes)

    def finish(self, first: int, last: int) -> Made:
        fences = np.concatenate(self._fences) if self._fences else np.empty(0, _FENCE)
        self._dir.write(fences.tobytes())
        self._dir.write(_FOOTER.pack(_MAGIC, self.hashes, len(fences), self.entries))
        for fh in (self._dir, self._pst):
            fh.flush()
            os.fsync(fh.fileno())
            fh.close()
        for tmp, final in zip(self._tmp, self._final):
            os.replace(tmp, final)
        size = sum(p.stat().st_size for p in self._final)
        return Made(self.name, first, last, self.entries, size)

    def drop(self) -> None:
        for fh in (self._dir, self._pst):
            fh.close()
        for tmp in self._tmp:
            tmp.unlink(missing_ok=True)


class Segment:
    """A finished segment, open for reading."""

    def __init__(self, folder: Path, name: str, first: int, last: int):
        self.folder, self.name, self.first, self.last = folder, name, first, last
        self._dir = self._pst = None
        files = paths(folder, name)
        try:
            self._dir = open(files[0], "rb", buffering=0)
            self._pst = open(files[1], "rb", buffering=0)
            whole = self._dir.seek(0, os.SEEK_END)
            if whole < _FOOTER.size:
                raise Damaged(f"{name} is too short")
            self._dir.seek(whole - _FOOTER.size)
            magic, self.hashes, fences, self.entries = _FOOTER.unpack(self._dir.read(_FOOTER.size))
            at = self.hashes * _DIR.itemsize
            if magic != _MAGIC or whole != at + fences * _FENCE.itemsize + _FOOTER.size \
                    or fences != -(-self.hashes // BLOCK) \
                    or self._pst.seek(0, os.SEEK_END) != self.entries * _POST.itemsize:
                raise Damaged(f"{name} isn't whole")
            self.fences = self._read(self._dir, at, fences, _FENCE)
            self.size = whole + self.entries * _POST.itemsize
        except OSError as exc:
            self.close()
            raise Damaged(f"{name}: {exc}") from exc
        except Damaged:
            self.close()
            raise

    @staticmethod
    def _read(fh, at: int, count: int, kind: np.dtype) -> np.ndarray:
        out = np.empty(count, dtype=kind)
        view = memoryview(out).cast("B") if count else b""
        fh.seek(at)
        got = 0
        while got < len(view):
            more = fh.readinto(view[got:])
            if not more:
                raise Damaged("a segment ends too early")
            got += more
        return out

    def close(self) -> None:
        for fh in (self._dir, self._pst):
            if fh is not None:
                fh.close()

    def rows(self, first: int, last: int) -> np.ndarray:
        return self._read(self._dir, first * _DIR.itemsize, max(0, last - first), _DIR)

    def posts(self, first: int, last: int) -> np.ndarray:
        return _from_disk(self._read(self._pst, first * _POST.itemsize, max(0, last - first), _POST))

    def find(self, wanted: np.ndarray) -> Iterator[tuple[int, np.ndarray]]:
        """(where in ``wanted``, its entries) for every hash that's here.
        ``wanted`` is sorted, so the disk goes one way."""
        if not self.hashes:
            return
        block = np.searchsorted(self.fences["hash"], wanted, side="right").astype(np.int64) - 1
        have, rows, starts = -1, None, None
        for i, b in enumerate(block.tolist()):
            if b < 0:
                continue
            if b != have:
                rows = self.rows(b * BLOCK, min(self.hashes, (b + 1) * BLOCK))
                starts = int(self.fences["start"][b]) + np.concatenate(
                    ([0], np.cumsum(rows["count"], dtype=np.int64)))
                have = b
            at = int(np.searchsorted(rows["hash"], wanted[i]))
            if at < len(rows) and rows["hash"][at] == wanted[i]:
                yield i, self.posts(int(starts[at]), int(starts[at + 1]))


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


def merge(folder: Path, name: str, parts: list[Segment], alive: np.ndarray,
          stop: Callable[[], bool] = lambda: False) -> Made:
    """One segment out of several neighbours, without the songs that are gone.
    A stretch of hashes at a time, so it takes the same memory for any size."""
    writer = Writer(folder, name)
    try:
        spots = [0] * len(parts)            # the next row of each part
        starts = [0] * len(parts)           # and its next entry
        for upto in _cuts(parts):
            if stop():
                raise Stopped()
            hashes, entries = [], []
            for i, part in enumerate(parts):
                end = part.hashes if upto is None else _row_of(part, upto)
                rows = part.rows(spots[i], end)
                n = int(rows["count"].sum(dtype=np.int64))
                found = part.posts(starts[i], starts[i] + n)
                keep = alive[(found >> np.uint64(OFFSET_BITS)).astype(np.int64)]
                hashes.append(np.repeat(rows["hash"], rows["count"])[keep])
                entries.append(found[keep])
                spots[i], starts[i] = end, starts[i] + n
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
    hashes = np.concatenate([p.fences["hash"] for p in parts])
    weight = np.concatenate([np.diff(np.append(p.fences["start"], p.entries).astype(np.int64))
                             for p in parts])
    order = np.argsort(hashes, kind="stable")
    hashes, total = hashes[order], np.cumsum(weight[order])
    done, last = 0, -1
    for i in range(len(hashes)):
        if total[i] - done >= MERGE_ENTRIES and int(hashes[i]) > last:
            last, done = int(hashes[i]), int(total[i])
            yield last
    yield None


def _row_of(part: Segment, value: int) -> int:
    """The first row whose hash isn't below ``value``."""
    b = int(np.searchsorted(part.fences["hash"], value, side="right")) - 1
    if b < 0:
        return 0
    rows = part.rows(b * BLOCK, min(part.hashes, (b + 1) * BLOCK))
    return b * BLOCK + int(np.searchsorted(rows["hash"], value, side="left"))


def tally(found: Iterable[tuple[np.ndarray, np.ndarray]], alive: np.ndarray) -> tuple[int | None, int, int]:
    """The offset vote over (entries, the places the query had that hash).

    A vote is for (song, place in the song - place in the query); the real one
    piles them onto one spot. Returns (song, its best, the best of any other),
    the numbers hear.vote gives. The acceptance rule is the caller's."""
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
        return None, 0, 0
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
    return int(song[edges[win]]), top, int(others.max()) if len(others) else 0
