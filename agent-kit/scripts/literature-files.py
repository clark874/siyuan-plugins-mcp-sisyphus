#!/usr/bin/env python3
"""本机原文清单。仅读取指定目录或经用户核准的批次，不启动网络服务。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import unicodedata


def norm(text):
    return unicodedata.normalize('NFKC', text).casefold().strip()


def doi(text):
    return re.sub(r'^(?:https?://(?:dx\.)?doi\.org/|doi\s*:\s*)', '', norm(text))


def compact(text):
    return ''.join(c for c in norm(text) if c.isalnum())


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for part in iter(lambda: f.read(1024 * 1024), b''):
            h.update(part)
    return h.hexdigest()


def fingerprint(path, old=None):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or getattr(info, 'st_flags', 0) & 0x40000000:
        raise ValueError('跳过链接、占位文件或特殊文件')
    stamp = [info.st_size, info.st_mtime_ns, info.st_ctime_ns]
    if old and old['stamp'] == stamp:
        return old
    value = digest(path)
    if path.lstat().st_ctime_ns != info.st_ctime_ns:
        raise ValueError('读取期间文件变化')
    return dict(stamp=stamp, sha256=value)


def scan(files, roots):
    skipped = []
    seen = set()
    for root in roots:
        root = root.expanduser().absolute()
        if root.is_symlink() or not root.is_dir():
            raise ValueError('扫描目录不可用')
        for base, dirs, names in os.walk(root, onerror=lambda err: skipped.append(err.filename)):
            dirs[:] = [d for d in dirs if not d.startswith('.') and d not in ('node_modules', '__pycache__')]
            for name in names:
                p = Path(base, name)
                if name.startswith('.') or p.suffix.lower() not in ('.pdf', '.md'):
                    continue
                key = str(p)
                try:
                    files[key] = fingerprint(p, files.get(key))
                    seen.add(key)
                except (ValueError, OSError):
                    skipped.append(key)
    # 不删除旧位置。丢失路径由检索时的哈希核对及重定位处理。
    return dict(scanned=len(seen), skipped=skipped[:10], skippedCount=len(skipped))


def register(db, manifest):
    for r in manifest['papers']:
        meta = r.get('metadata') or r.get('zoteroItem') or {}
        doc = r.get('documentId', '')
        if doc and not re.fullmatch(r'\d{14}-[a-z0-9]{7}', doc):
            raise ValueError('思源文档编号无效')
        identifier = doi(meta.get('DOI', ''))
        key = doc or r['sourceSha256']
        row = dict(documentId=doc, title=meta.get('title', ''), doi=identifier,
                   workId=r.get('workId') or identifier or key, version=r.get('sourceVersion', ''),
                   projects=r.get('projects', []))
        for kind, ext in [('source', '.md'), ('pdf', '.pdf')]:
            path = r.get(kind+'Path')
            if not path and kind == 'pdf' and not r.get('pdfSha256'):
                continue
            if not path or not Path(path).is_absolute() or Path(path).suffix.lower() != ext:
                raise ValueError('登记文件必须是相应格式的绝对路径')
            info = fingerprint(Path(path))
            if info['sha256'] != r[kind+'Sha256']:
                raise ValueError('文件指纹与清单不一致')
            db['files'][path] = info
            row[kind] = info['sha256']
        # 先在本机登记、再回填思源文档号。只接纳完全一致的未绑定项。
        original = db['papers'].get(row['source'])
        if doc and original:
            if original != dict(row, documentId=''):
                raise ValueError('未绑定正文的版本或归属不符，请先核对')
            del db['papers'][row['source']]
        if not doc:
            bound = [p for p in db['papers'].values() if p['source'] == row['source'] and p['documentId']]
            if bound:
                if len(bound) == 1 and dict(bound[0], documentId='') == row:
                    continue
                raise ValueError('该正文已有文档号，请按文档号复核')
        old = db['papers'].get(key)
        if old and old != row:
            raise ValueError('登记冲突，须核实版本和归属，既有记录保持不变')
        db['papers'][key] = row


def locate(pdf, quote):
    text = re.sub(r'(?m)^\{:[^\n]*\}\s*$', '', quote)
    q = compact(text)
    if len(q) < 40:
        return dict(status='insufficient_text')
    try:
        proc = subprocess.run(['pdftotext', '-enc', 'UTF-8', str(pdf), '-'], timeout=30,
                              check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return dict(status='text_unavailable')
    pages = [compact(p) for p in proc.stdout.decode('utf-8', 'replace').split('\f')]
    if not any(pages):
        return dict(status='no_text_layer')
    whole = [i for i, page in enumerate(pages, 1) if q in page]
    if whole:
        return dict(status='normalized_page' if len(whole) == 1 else 'multiple_pages', filePages=whole)
    hits = set()
    for length in (160, 100, 60, 40):
        for start in range(0, min(len(q), 2000)-length+1, 10):
            match = [i for i, page in enumerate(pages, 1) if q[start:start+length] in page]
            if len(match) == 1:
                hits.add(match[0])
        if hits:
            return dict(status='fragment_only', filePages=sorted(hits), chars=length)
    return dict(status='unmatched')


def verified_path(paths, expected, extension):
    for path in paths.get(expected, []):
        try:
            if Path(path).suffix.lower() == extension and fingerprint(Path(path))['sha256'] == expected:
                return path
        except (ValueError, OSError):
            continue
    return None


def find(db, args):
    by_hash = {}
    for path, info in db['files'].items():
        by_hash.setdefault(info['sha256'], []).append(path)
    if args.filename:
        matches = [dict(path=p, sha256=v['sha256']) for p, v in db['files'].items()
                   if norm(args.filename) in norm(Path(p).name)]
        return dict(status='file_candidates', count=len(matches), files=matches[args.offset:args.offset+args.limit])
    ids = [p for p in db['papers'].values() if (not args.doi or doi(args.doi) == p['doi'])
           and (not args.document_id or p['documentId'] == args.document_id)
           and (not args.title or norm(args.title) in norm(p['title']))
           and (not args.project or norm(args.project) in [norm(t) for t in p['projects']])]
    omitted = 0
    if args.text:
        results = []
        for row in ids:
            md = verified_path(by_hash, row['source'], '.md')
            if not md:
                omitted += 1
                continue
            try:
                body = Path(md).read_text(encoding='utf-8')
            except (OSError, UnicodeError):
                omitted += 1
                continue
            # 只查已经登记的正文，返回命中行与邻近短文本，禁止把文件名候选当全文。
            for line, paragraph in enumerate(body.splitlines(), 1):
                pos = norm(paragraph).find(norm(args.text))
                if pos >= 0:
                    results.append(dict(row, line=line, snippet=paragraph.strip()[max(0, pos-85):pos+180]))
                    break
        ids = results
    out = []
    unique = len(ids) == 1 and (args.document_id or args.doi or args.title)
    if args.quote and not unique:
        raise ValueError('请用文档编号或书目限定唯一正文后再核页')
    for row in ids[args.offset:args.offset+args.limit]:
        item = dict(row)
        for kind in ('source', 'pdf'):
            if kind not in row:
                continue
            p = verified_path(by_hash, row[kind], '.md' if kind == 'source' else '.pdf')
            if p:
                item[kind+'Path'] = p
            else:
                item[kind+'Unavailable'] = True
        if args.quote:
            text = re.sub(r'(?m)^\{:[^\n]*\}\s*$', '', args.quote)
            if 'sourcePath' not in item or compact(text) not in compact(Path(item['sourcePath']).read_text(encoding='utf-8')):
                item['location'] = dict(status='markdown_unconfirmed')
            elif 'pdfPath' in item:
                item['location'] = locate(item['pdfPath'], text)
            else:
                item['location'] = dict(status='pdf_unavailable')
        out.append(item)
    return dict(status=('incomplete' if omitted else 'not_found') if not ids else 'found' if unique else 'candidates',
                count=len(ids), papers=out, unreadable=omitted, partial=bool(omitted),
                nextOffset=args.offset + args.limit if args.offset + args.limit < len(ids) else None)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--library', type=Path, default=Path.home()/'literature'/'index.json')
    sub = ap.add_subparsers(dest='action', required=True)
    for action in ('scan', 'register'):
        cmd = sub.add_parser(action)
        cmd.add_argument('--execute', action='store_true')
        if action == 'scan':
            cmd.add_argument('roots', type=Path, nargs='+')
        else:
            cmd.add_argument('manifest', type=Path)
    cmd = sub.add_parser('find')
    for field in ('doi', 'document-id', 'title', 'project', 'filename', 'quote', 'text'):
        cmd.add_argument('--'+field)
    cmd.add_argument('--offset', type=int, default=0)
    cmd.add_argument('--limit', type=int, default=10)
    args = ap.parse_args()
    dest = args.library.expanduser()
    if dest.is_symlink():
        raise ValueError('不接受清单符号链接')
    before = dest.read_bytes() if dest.exists() else None
    db = json.loads(before) if before is not None else dict(schema=1, papers={}, files={})
    if db['schema'] != 1:
        raise ValueError('清单版本或路径不支持')
    if args.action == 'find':
        if before is None:
            raise ValueError('本机尚未建立清单')
        if not (0 < args.limit <= 100 and args.offset >= 0) or (args.filename and any(
                (args.doi, args.document_id, args.title, args.project, args.quote, args.text))):
            raise ValueError('分页或文件名组合条件无效')
        result = find(db, args)
    else:
        result = {}
        if args.action == 'scan':
            result = scan(db['files'], args.roots)
        else:
            register(db, json.loads(args.manifest.read_text(encoding='utf-8')))
        data = json.dumps(db, ensure_ascii=False, sort_keys=True).encode()
        result.update(papers=len(db['papers']), files=len(db['files']), changed=data != before, executed=False)
        if args.execute and data != before:
            dest.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            tmp = Path(f.name)
            lock = dest.with_name(dest.name+'.lock')
            locked = False
            try:
                with lock.open('xb'):
                    locked = True
                if (dest.read_bytes() if dest.exists() else None) != before:
                    raise ValueError('清单发生并发变化，请重读')
                if before is not None:
                    backup = dest.with_name(dest.name+'.'+hashlib.sha256(before).hexdigest()+'.bak')
                    if not backup.exists():
                        with backup.open('xb') as copy:
                            os.chmod(backup, 0o600)
                            copy.write(before)
                os.replace(tmp, dest)
                result['executed'] = True
            finally:
                if locked:
                    lock.unlink(missing_ok=True)
                tmp.unlink(missing_ok=True)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
