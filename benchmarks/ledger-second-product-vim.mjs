// Usage: node ledger-second-product-vim.mjs INSTALLED_LEDGER_ROOT OUTPUT_JSON
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const [pkg, output] = process.argv.slice(2).map((p) => path.resolve(p));
if (!output) throw Error('Supply an installed Hunkledger directory and an output path');
const manifest = JSON.parse(fs.readFileSync(path.join(pkg,'package.json')));
const cli = path.join(pkg, 'bin/ledger.mjs');
const env = {PATH:process.env.PATH, GIT_CONFIG_GLOBAL:os.devNull, GIT_CONFIG_NOSYSTEM:'1',
  GIT_AUTHOR_NAME:'Fixture', GIT_AUTHOR_EMAIL:'fixture@example.invalid',
  GIT_COMMITTER_NAME:'Fixture', GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
const repeats = 7;
const cases = [
  {name:'replace a later edit', eol:'\n', extra:'replace'},
  {name:'remove a later insertion', eol:'\n', extra:'insert'},
  {name:'restore a CRLF replacement', eol:'\r\n', extra:'replace'},
];

function fixture(c, tool) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ledger-vim-'));
  try {
    const run = (cmd,args) => execFileSync(cmd, args, {cwd:dir,env,encoding:'utf8'});
    const git = (...args) => run('git',args);
    const file = path.join(dir,'sample.txt');
    const base = Array.from({length:18}, (_,i)=>'Sample line '+(i+1));
    const write = (lines) => fs.writeFileSync(file, lines.join(c.eol)+c.eol);
    write(base);
    git('init','-q');
    git('config','core.autocrlf','false');
    git('add','sample.txt'); git('commit','-qm','baseline');
    const trace = path.join(dir,'.git','fixture.jsonl');
    fs.writeFileSync(trace,JSON.stringify({type:'user',promptId:'p1',message:{content:'Update the first line of sample.txt.'}})+'\n');
    if(tool==='hunkledger') run(process.execPath,[cli,'start','--transcript',trace]);
    const expected = [...base]; expected[0]='Requested first line';
    const live = [...expected];
    live.splice(13,c.extra==='insert'?0:1,'Unrequested line');
    write(live);
    let command, args;
    if(tool==='hunkledger') {
      const audit = JSON.parse(run(process.execPath,[cli,'run','--no-judge','--json','--transcript',trace]));
      const hunk = audit.rows.find(h=>h.added.some(line=>line.includes('Unrequested line')));
      assert.ok(hunk,'The reviewer must be able to select the extra edit');
      command=process.execPath;
      args=[cli,'revert',hunk.id,'--yes','--transcript',trace];
    } else {
      const original=path.join(dir,'.git','baseline.txt');
      fs.writeFileSync(original,execFileSync('git',['show','HEAD:sample.txt'],{cwd:dir,env}));
      command='vimdiff';
      args=['-Nu','NONE','-U','NONE','-i','NONE','-n','-es',file,original,
        '-c','call cursor(14,1)','-c','diffget 2','-c','write','-c','qall!'];
    }
    const start=performance.now();
    run(command,args);
    const ms=Number((performance.now()-start).toFixed(2));
    assert.deepEqual(fs.readFileSync(file),Buffer.from(expected.join(c.eol)+c.eol));
    assert.equal(git('diff','--cached','--name-only'),'');
    return ms;
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
const results = [];
for (const c of cases) {
  const samples={hunkledger:[],vimdiff:[]};
  for(let n=0;n<repeats;n++) {
    for(const name of n%2 ? ['vimdiff','hunkledger'] : ['hunkledger','vimdiff']) samples[name].push(fixture(c,name));
  }
  const median = a=>[...a].sort((x,y)=>x-y)[Math.floor(a.length/2)];
  results.push({name:c.name,completedByteExact:{hunkledger:repeats,vimdiff:repeats},
    processWallMedianMs:{hunkledger:median(samples.hunkledger),vimdiff:median(samples.vimdiff)},samplesMs:samples});
}
const record={
  task:'Restore one preselected hunk inside a text file while preserving a second edit and the clean index.',
  products:{hunkledger:manifest.version,vimdiff:execFileSync('vimdiff',['--version'],{encoding:'utf8'}).split('\n').slice(0,3),
    vimCommandReference:'https://vimhelp.org/diff.txt.html#%3Adiffget'},
  environment:{os:process.platform,arch:process.arch,node:process.version,git:execFileSync('git',['--version'],{encoding:'utf8'}).trim()},
  repeats,results,
  methodology:'Fresh independent Git repositories, one file, 18 baseline lines. Both tools receive a known edit selection. Before timing, Ledger captures an audit and Vim receives an exact HEAD copy. Timing covers a fresh command process through success including file writing and Ledger stale-diff/index checks. Alternating order, warm OS cache. No timing of human review, rule checks, origin attribution, branch split, or earlier preparation. This compares the narrow text restoration operation with a general-purpose diff editor.',
};
fs.writeFileSync(output,JSON.stringify(record,null,2)+'\n');
console.log(JSON.stringify(results.map(r=>({case:r.name,checks:r.completedByteExact,medianMs:r.processWallMedianMs})),null,2));
