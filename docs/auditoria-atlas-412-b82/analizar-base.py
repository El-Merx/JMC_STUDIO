import ast
import csv
import hashlib
import subprocess
import json
import re
from collections import Counter, defaultdict
from pathlib import Path
import posixpath

folder = Path('docs/auditoria-atlas-412-b82')
matrix = folder / 'cobertura.tsv'
with matrix.open() as handle:
    reader = csv.DictReader(handle, dialect='excel-tab')
    rows = list(reader)
    headers = reader.fieldnames

paths = {row['archivo'] for row in rows}
pending = [row for row in rows if row['estado'] not in ('Excluido', 'Documentación o metadatos') and not row['evidencia'].startswith('INFORME.md, hallazgos')]
script_suffixes = ('.ts', '.tsx', '.mjs', '.cjs', '.js')
# Validate the JavaScript/TypeScript syntax with the same esbuild dependency as ATLAS.
parser = """
import { readFile } from 'node:fs/promises';
import { transform } from './JMC_Studio_ATLAS/node_modules/esbuild/lib/main.js';
for (const file of process.argv.slice(1)) {
  const extension = file.split('.').at(-1);
  const loader = extension === 'ts' || extension === 'tsx' ? extension : 'js';
  await transform(await readFile(file, 'utf8'), { loader, sourcefile: file });
}
"""
script_paths = [row['archivo'] for row in pending if row['archivo'].endswith(script_suffixes)]
subprocess.run(['node', '--input-type=module', '-e', parser, '--', *script_paths], check=True)
relative_extensions = (*script_suffixes, '.json', '.css', '.html', '.h')
prefix = 'JMC_Studio_ATLAS/'
route_pattern = re.compile(r"['`\"](/api/[a-z0-9_./:-]+)", re.I)
source_pattern = re.compile(r'^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|func|def|add_library|add_executable)\s*\(?\s*([\w:]+)', re.M)
checks = {
    'temporizadores': r'\b(?:setInterval|setTimeout|requestAnimationFrame|time\.NewTicker)\s*\(',
    'streams/procesos': r'\b(?:spawn|spawnSync|execFile|execFileSync|subprocess\.(?:run|Popen)|MediaRecorder|getUserMedia|exec\.Command)\s*\(',
    'manejo de errores silencioso': r'catch\s*(?:\([^)]*\))?\s*\{\s*(?:/\*[^*]*\*/\s*)?\}|catch\(\(\)\s*=>\s*\{\s*\}\)',
    'archivos temporales': r'\b(?:mkdtemp|tmpdir|os\.CreateTemp|tempfile\.)',
    'concurrencia nativa': r'\b(?:std::(?:mutex|atomic|thread|lock_guard|unique_lock)|WaitForSingleObject|Interlocked\w*)\b',
    'cambio estructural RT': r'\b(?:resize|reserve|push_back|assign|make_unique|make_shared)\s*\(',
}
compiled = {label: re.compile(pattern) for label, pattern in checks.items()}
incoming = defaultdict(set)
outgoing = defaultdict(set)
details = {}
for row in rows:
    name = row['archivo']
    if row['estado'] in ('Documentación o metadatos', 'Excluido'):
        continue
    raw = Path(name).read_bytes()
    digest = hashlib.sha1(b'blob ' + str(len(raw)).encode() + b'\0' + raw).hexdigest()
    if digest != row['blob_git']:
        raise ValueError(f'Se esperaba el blob de Build #82: {name}')
    code = raw.decode('utf-8-sig')
    relative = name.removeprefix(prefix)
    deps = row['dependencias_estaticas_detectadas'].split('; ') if row['dependencias_estaticas_detectadas'] else []
    unresolved = []
    for dep in deps:
        if not dep.startswith('.') and not (name.endswith(('.h','.cpp')) and dep.endswith('.h')):
            continue
        target = posixpath.normpath(posixpath.join(posixpath.dirname(name), dep))
        candidates = [target, *(target + ext for ext in relative_extensions),
                      *(target + '/index' + ext for ext in relative_extensions)]
        match = next((c for c in candidates if c in paths), None)
        if match:
            incoming[match].add(name)
            outgoing[name].add(match)
        elif dep.startswith('.'):
            unresolved.append(dep)
    if row not in pending:
        continue
    artifact = Path(name)
    syntax = 'Lectura y huella del blob'
    declarations = [f'{m[1]}:{code.count(chr(10), 0, m.start(1)) + 1}' for m in source_pattern.finditer(code)]
    if artifact.suffix == '.py':
        tree = ast.parse(code, filename=name)
        declarations = [f'{node.name}:{node.lineno}' for node in ast.walk(tree)
                        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]
        syntax = 'AST Python válido'
    elif artifact.suffix == '.json':
        obj = json.loads(code)
        declarations = list(obj) if isinstance(obj, dict) else []
        syntax = 'JSON válido'
    elif artifact.suffix in script_suffixes:
        syntax = 'Sintaxis JavaScript/TypeScript comprobada por parser'
    routes = sorted(set(route_pattern.findall(code)))
    flags = {}
    for label, regex in compiled.items():
        if label == 'cambio estructural RT' and not name.endswith(('.cpp', '.h')):
            continue
        matches = list(regex.finditer(code))
        if matches:
            flags[label] = {'count': len(matches), 'lines': sorted({code.count('\n', 0, m.start()) + 1 for m in matches})}
    details[name] = {'syntax': syntax, 'symbols': declarations, 'routes': routes, 'unresolved_relative': unresolved, 'markers': flags}

with (folder/'analisis-estatico.jsonl').open('w') as output:
    for name, detail in details.items():
        detail['outgoing'] = sorted(outgoing[name])
        detail['incoming'] = sorted(incoming[name])
        output.write(json.dumps({'path': name, **detail}, ensure_ascii=False) + '\n')

connections = Counter()
def module(name):
    parts = name.removeprefix(prefix).split('/')
    return '/'.join(parts[:2]) if parts[0] in {'src','native'} else parts[0]
for start, targets in outgoing.items():
    for end in targets:
        if module(start) != module(end):
            connections[(module(start),module(end))] += 1
with (folder/'interdependencias.tsv').open('w') as output:
    output.write('origen\tdestino\treferencias_resueltas\n')
    for (start,end), hits in sorted(connections.items()):
        output.write(f'{start}\t{end}\t{hits}\n')
print(f'{len(details)} archivos base verificados y analizados; {sum(map(len,outgoing.values()))} enlaces internos resueltos.')
