import fs from 'node:fs';
import { createRequire } from 'node:module';
const ts = createRequire(import.meta.url)(process.env.JMC_AUDIT_TYPESCRIPT || 'typescript');
import { createHash } from 'node:crypto';

const docs='docs/auditoria-atlas-412-b82';
const rows=fs.readFileSync(`${docs}/cobertura.tsv`,'utf8').trimEnd().split('\n').slice(1)
  .map(line=>line.split('\t'));
const pending=rows.filter(row=>row[3].includes('revisión lógica pendiente') || row[3]==='Revisión lógica estática registrada');
const inventory=new Map(fs.readFileSync(`${docs}/analisis-estatico.jsonl`,'utf8').trimEnd().split('\n')
  .map(line=>{ const entry=JSON.parse(line);return [entry.path,entry]; }));
const tests=fs.readFileSync(`${docs}/pruebas-base-npm.txt`,'utf8');
const selectors={
  'lifecycle':/\b(?:dispose|close|end|stop|shutdown|cleanup|release|removeEventListener|terminate)\s*\(/i,
  'validation':/\b(?:assert|validate|verify|throw|reject|abort|!isfinite|!std::isfinite)\b/i,
  'state':/\b(?:setState|std::atomic|std::mutex|applyState|updateState|sqlite|writeFile|persist)\b/i,
  'allocation':/\b(?:new (?:Array|Float32Array|AudioBuffer|VideoFrame)|malloc|resize|push_back|Buffer\.alloc|reserve)\b/,
  'platform':/\b(?:process\.platform|_WIN32|GOOS|PowerShell|Windows|WASAPI|ASIO|linux)\b/i,
  'failure':/\b(?:catch|Error|fail|error|fallback|false|throw)\b/,
};
const summary=[];
for (const [file,responsibility,, ,,, ,blob] of pending) {
  const raw=fs.readFileSync(file);
  if (createHash('sha1').update(`blob ${raw.length}\0`).update(raw).digest('hex')!==blob) throw Error(`Base changed: ${file}`);
  const content=raw.toString('utf8');
  const scope=inventory.get(file);
  const found={};
  for (const [tag,regex] of Object.entries(selectors)) {
    const lines=content.split('\n').flatMap((line,i)=>regex.test(line)?[i+1]:[]);
    if (lines.length) found[tag]=lines;
  }
  const result={file,responsibility,blob,outgoing:scope.outgoing,incoming:scope.incoming,found};
  if (/\.[cm]?[jt]sx?$/.test(file)) {
    const parsed=ts.createSourceFile(file,content,ts.ScriptTarget.Latest,true);
    const name=n=>n.getText(parsed).slice(0,175);
    const line=n=>parsed.getLineAndCharacterOfPosition(n.getStart(parsed)).line+1;
    const logic={entry:[],tests:[],catchEmpty:[],async:[],stateWrites:[],waits:[],callbacks:[],conditions:0};
    const visit=node=>{
      if (ts.isFunctionLike(node) && node.name && ts.isIdentifier(node.name)) logic.entry.push([line(node),name(node.name)]);
      if (ts.isCatchClause(node) && !node.block.statements.length) logic.catchEmpty.push(line(node));
      if (ts.isAwaitExpression(node)) logic.async.push(line(node));
      if (ts.isIfStatement(node)||ts.isConditionalExpression(node)||ts.isCaseClause(node)) logic.conditions++;
      if (ts.isCallExpression(node)) {
        const target=name(node.expression);
        if (/^(?:it|test)(?:\.(?:skip|only))?$/.test(target) && node.arguments[0]) {
          const label=node.arguments[0].text;
          logic.tests.push([line(node),typeof label==='string'?label:name(node.arguments[0])]);
        }
        if (/^(?:set[A-Z]\w+|(?:\w+\.)*(?:writeFile|setItem|dispatch|configureTrack|loadAudioClip))$/.test(target))
          logic.stateWrites.push([line(node),target]);
        if (/^(?:\w+\.)?(?:setTimeout|setInterval|requestAnimationFrame|spawn|fetch)$/.test(target))
          logic.waits.push([line(node),target]);
        if (/^(?:React\.)?use(?:Effect|LayoutEffect|Callback|Memo)$/.test(target)) logic.callbacks.push([line(node),target]);
      }
      ts.forEachChild(node,visit);
    };
    visit(parsed);
    result.logic=logic;
    if (logic.tests.length) result.baselineTests=logic.tests.map(([n,title])=>[n,title,tests.includes(title)]);
  } else {
    result.logic={entry:scope.symbols};
  }
  summary.push(result);
}
if (summary.length!==221) throw Error(`Expected 221 entries, got ${summary.length}`);
fs.writeFileSync(`${docs}/revision-logica.jsonl`,summary.map(row=>JSON.stringify(row)).join('\n')+'\n');
console.log(`221 archivos comparados por blob, dependencias, límites, salidas y operaciones con efectos.`);
