#!/usr/bin/env python3
"""scan_local_paths.py: print every local path or local host name in the given files, one per line.

Usage: scan_local_paths.py [--allow <prefix>]... <file>...

The fixtures under replay/fixtures are committed to a public repository, and a path such as
/home/<user>/... or C:\\Users\\<user>\\..., or a LAN host name, names the machine and the person a
capture was taken on. This prints each such string found, sorted and unique, as `<file>: <match>`;
nothing when there is none.

WHAT IS LOOKED FOR, in the raw text, so keys and values are both covered:
  * absolute local paths: /home/ /Users/ /root/ /tmp/ /var/tmp/ /private/var/ /var/folders/
    /nix/store/ /mnt/ /Volumes/ /opt/;
  * Windows drive paths: C:\\... or C:/... (any drive letter);
  * home-relative paths: ~/...;
  * parent-relative paths, ../..., which leave the directory they are written in;
  * local host names: *.home.arpa, *.local;
  * file URLs: file:///... and file://<host>/....
A match is not taken when the character before it is a letter, digit or '+', so the '/' inside
base64 or hex, and the 's:/' inside 'https://', never match.

--allow <prefix> exempts matches that start with <prefix> (upstream's own build paths inside the
decode of a published container are the one such case among the fixtures).

IT FAILS RATHER THAN PASSING SILENTLY. Every file is read as UTF-8, and every *.json file is parsed;
a file that cannot be read or parsed is a failure (exit 3) naming the file, never an empty answer.
Exit 0 means every file was read (and parsed) and the output is the complete list.
"""
import json
import re
import sys

PATTERN = re.compile(r'''(?x)
    (?<![A-Za-z0-9+])(?:/home/|/Users/|/root/|/tmp/|/var/tmp/|/private/var/|/var/folders/|/nix/store/|/mnt/|/Volumes/|/opt/)[^"\s,\]]*
  | (?<![A-Za-z0-9+.\-])[A-Za-z]:(?:\\\\|\\|/)(?![\\/])[^"\s,\]]*
  | (?<![A-Za-z0-9])~/[^"\s,\]]*
  | (?:^|(?<=[\s"'=(\[]))\.\./[^"\s,\]]*
  | \b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.home\.arpa\b
  | \b[A-Za-z0-9-]+\.local\b
  | file://[^/\s"][^"\s]*
  | file:///[^"\s]*
''')


def main(argv):
    allow = []
    files = []
    i = 0
    while i < len(argv):
        if argv[i] == '--allow':
            if i + 1 >= len(argv):
                print('scan_local_paths: --allow needs a prefix', file=sys.stderr)
                return 2
            allow.append(argv[i + 1])
            i += 2
        else:
            files.append(argv[i])
            i += 1
    if not files:
        print('scan_local_paths: no files given', file=sys.stderr)
        return 2
    found = []
    for f in files:
        try:
            text = open(f, encoding='utf-8').read()
        except (OSError, UnicodeDecodeError) as e:
            print(f'scan_local_paths: cannot read {f}: {e}', file=sys.stderr)
            return 3
        if f.endswith('.json'):
            try:
                json.loads(text)
            except ValueError as e:
                print(f'scan_local_paths: {f} does not parse as JSON: {e}', file=sys.stderr)
                return 3
        for m in PATTERN.finditer(text):
            hit = m.group(0).strip()
            if not any(hit.startswith(a) for a in allow):
                found.append(f'{f}: {hit}')
    for line in sorted(set(found)):
        print(line)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
