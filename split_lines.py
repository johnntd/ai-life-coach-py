import argparse, math, re
from pathlib import Path
from typing import Callable, Optional, Tuple
# python3 test.py static/app.js -n 500 -o chunks/.

# ---------- comment builders ----------
def comment_builder_for(ext: str) -> Optional[Callable[[str], str]]:
    ext = ext.lower()
    if ext in {".py", ".sh", ".rb", ".pl", ".r", ".toml", ".yaml", ".yml"}:
        return lambda msg: f"# {msg}\n"
    if ext in {".ini", ".cfg"}:
        return lambda msg: f"; {msg}\n"
    if ext in {".c", ".h", ".cpp", ".hpp", ".cc", ".cxx", ".cs", ".java", ".js", ".ts", ".go", ".kt", ".swift", ".php"}:
        return lambda msg: f"// {msg}\n"
    if ext in {".css"}:
        return lambda msg: f"/* {msg} */\n"
    if ext in {".html", ".htm", ".xml", ".md", ".markdown", ".vue", ".svelte"}:
        return lambda msg: f"<!-- {msg} -->\n"
    if ext in {".json"}:
        return None
    return lambda msg: f"# {msg}\n"

# detect existing PART header (to avoid duplicates)
RX_PART_HDR = re.compile(r"""^\s*(?:#|//|;|/\*|<!--)?\s*.+?:\s*PART\[\d+/\d+\]\s*(?:\*/|-->)?\s*$""", re.IGNORECASE)

# detect BEGIN banners (commented or not), e.g. // BEGIN: PART 1/11
RX_BEGIN = re.compile(r"""^\s*(?:#|//|;|/\*|<!--)?\s*BEGIN\s*:.*$""", re.IGNORECASE)

def is_prolog_line(line: str) -> bool:
    s = line.lstrip()
    return line.startswith("#!") or s.startswith("<?xml") or s.upper().startswith("<!DOCTYPE") or s.startswith("<?php")

def split_file(src_path: Path, lines_per: int = 500, outdir: Path | None = None) -> list[Path]:
    if not src_path.is_file():
        raise FileNotFoundError(f"No such file: {src_path}")
    outdir = outdir or src_path.parent
    outdir.mkdir(parents=True, exist_ok=True)

    total_lines = sum(1 for _ in src_path.open("r", encoding="utf-8", errors="ignore"))
    if total_lines == 0:
        return []

    total_parts = math.ceil(total_lines / lines_per)
    pad = max(2, len(str(total_parts)))
    stem, suffix = src_path.stem, src_path.suffix
    filename = src_path.name  # full original filename like "app.js"
    make_comment = comment_builder_for(suffix)
    created: list[Path] = []

    def open_new_part(idx: int) -> Tuple[Path, any]:
        name = f"{stem}.part{str(idx).zfill(pad)}{suffix}"
        out_path = outdir / name
        fout = out_path.open("w", encoding="utf-8", errors="ignore", newline="")
        created.append(out_path)
        return out_path, fout

    with src_path.open("r", encoding="utf-8", errors="ignore") as fin:
        part_idx = 0
        fout = None
        pending_header = False
        try:
            for i, line in enumerate(fin, start=1):
                # rotate file
                if (i - 1) % lines_per == 0:
                    if fout:
                        # ensure header exists before closing
                        if pending_header:
                            fout.write(f"=== {filename} PART {part_idx}/{total_parts} ===\n")
                            pending_header = False
                        fout.write("\n" + f"=== END PART {part_idx}/{total_parts} ===\n")
                        fout.close()
                    part_idx += 1
                    _, fout = open_new_part(part_idx)
                    pending_header = True

                if pending_header:
                    # pass-through required prologs first
                    if is_prolog_line(line):
                        fout.write(line)
                        continue

                    # drop any leading BEGIN banner line
                    if RX_BEGIN.match(line):
                        # swallow BEGIN, add header, continue
                        fout.write(f"=== {filename} PART {part_idx}/{total_parts} ===\n")
                        pending_header = False
                        continue

                    # add header unless it's already there
                    fout.write(f"=== {filename} PART {part_idx}/{total_parts} ===\n")
                    pending_header = False

                fout.write(line)
        finally:
            if fout:
                if pending_header:
                    fout.write(f"=== {filename} PART {part_idx}/{total_parts} ===\n")
                    pending_header = False
                fout.write("\n" + f"=== END PART {part_idx}/{total_parts} ===\n")
                fout.close()

    return created

def main():
    p = argparse.ArgumentParser(description="Split a file by line count and add filename-prefixed PART[i/n] headers.")
    p.add_argument("src", type=Path, help="Source file (e.g., app.js)")
    p.add_argument("-n", "--lines", type=int, default=500, help="Lines per chunk (default: 500)")
    p.add_argument("-o", "--outdir", type=Path, default=None, help="Output directory (default: source dir)")
    args = p.parse_args()

    files = split_file(args.src, lines_per=args.lines, outdir=args.outdir)
    print(f"Created {len(files)} part(s):")
    for fp in files:
        print(" -", fp)

if __name__ == "__main__":
    main()
