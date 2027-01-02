// Run from the clean release commit, then commit market.json separately (no self-referential SHA).
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import pkg from '../package.json' with {type:'json'};
import zh from '../locale/zh.json' with {type:'json'};
import en from '../locale/en.json' with {type:'json'};
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim();
const commit = git('rev-parse','HEAD');
if (!/^[0-9a-f]{40}$/.test(commit) || git('status','--porcelain','--untracked-files=no')) throw Error('Use a clean release commit');
const url = 'https://github.com/X1039538408/dsh-codex-effort-slider';
const localize = key => ({zh:zh.meta[key],en:en.meta[key]});
const index = {format:1, title:localize('title'), plugins:[{
  name:pkg.name, title:localize('title'), description:localize('description'),
  author:pkg.author, homepage:url, repository:{url}, metadata:{keywords:pkg.keywords},
  icon:`https://raw.githubusercontent.com/X1039538408/dsh-codex-effort-slider/${commit}/icon.svg`,
  versions:[{version:pkg.version, publishTimestamp:Number(git('show','-s','--format=%ct','HEAD')), engines:{dsh:pkg.engines.dsh}, source:{type:'git',url:url+'.git',commit}}]
}]};
writeFileSync('market.json',JSON.stringify(index,null,2)+'\n');
