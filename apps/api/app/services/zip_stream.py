"""Stream ZIP archives (STORE only) without holding the full archive in memory."""

from __future__ import annotations

import struct
import time
import zlib
from collections.abc import Iterable, Iterator
from pathlib import Path


def _u16(n: int) -> bytes:
    return struct.pack("<H", n & 0xFFFF)


def _u32(n: int) -> bytes:
    return struct.pack("<I", n & 0xFFFFFFFF)


def _dos_time_date(mtime: float | None = None) -> tuple[int, int]:
    t = time.localtime(mtime if mtime is not None else time.time())
    dos_time = (t.tm_hour << 11) | (t.tm_min << 5) | (t.tm_sec // 2)
    dos_date = ((t.tm_year - 1980) << 9) | (t.tm_mon << 5) | t.tm_mday
    return dos_time, dos_date


def iter_store_zip(
    entries: Iterable[tuple[str, Path]],
    *,
    chunk_size: int = 256 * 1024,
) -> Iterator[bytes]:
    """
    Yield a ZIP file as chunks (STORE + data descriptors, single read per file).
    Each entry is (archive_name, filesystem_path). Missing files are skipped.
    """
    central_parts: list[bytes] = []
    offset = 0
    count = 0

    for name, path in entries:
        if not path.is_file():
            continue
        raw_name = name.encode("utf-8")
        st = path.stat()
        dos_time, dos_date = _dos_time_date(st.st_mtime)
        # GP flag bit 3: sizes/CRC come in the data descriptor after the payload.
        gp_flag = 0x08

        local = b"".join(
            [
                _u32(0x04034B50),
                _u16(20),
                _u16(gp_flag),
                _u16(0),  # STORE
                _u16(dos_time),
                _u16(dos_date),
                _u32(0),
                _u32(0),
                _u32(0),
                _u16(len(raw_name)),
                _u16(0),
                raw_name,
            ]
        )
        yield local
        offset_before = offset
        offset += len(local)

        crc = 0
        size = 0
        with path.open("rb") as fh:
            while True:
                chunk = fh.read(chunk_size)
                if not chunk:
                    break
                crc = zlib.crc32(chunk, crc) & 0xFFFFFFFF
                size += len(chunk)
                offset += len(chunk)
                yield chunk

        descriptor = b"".join(
            [
                _u32(0x08074B50),
                _u32(crc),
                _u32(size),
                _u32(size),
            ]
        )
        yield descriptor
        offset += len(descriptor)

        central = b"".join(
            [
                _u32(0x02014B50),
                _u16(20),
                _u16(20),
                _u16(gp_flag),
                _u16(0),
                _u16(dos_time),
                _u16(dos_date),
                _u32(crc),
                _u32(size),
                _u32(size),
                _u16(len(raw_name)),
                _u16(0),
                _u16(0),
                _u16(0),
                _u16(0),
                _u32(0),
                _u32(offset_before),
                raw_name,
            ]
        )
        central_parts.append(central)
        count += 1

    central_dir = b"".join(central_parts)
    end = b"".join(
        [
            _u32(0x06054B50),
            _u16(0),
            _u16(0),
            _u16(count),
            _u16(count),
            _u32(len(central_dir)),
            _u32(offset),
            _u16(0),
        ]
    )
    if central_dir:
        yield central_dir
    yield end
