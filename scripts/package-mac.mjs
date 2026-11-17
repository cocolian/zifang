import {packager} from '@electron/packager';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
process.chdir(root);
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('This build targets Apple Silicon macOS only');
const pkg=JSON.parse(await fs.readFile('package.json','utf8'));
const dist=path.join(root,'dist');await fs.mkdir(dist,{recursive:true});
const work=await fs.mkdtemp(path.join(dist,'mac-build-'));
const run=(bin,args)=>execFileSync(bin,args,{stdio:'inherit',env:{...process.env,SWIFT_MODULECACHE_PATH:path.join(work,'swift-cache')}});
const iconset=path.join(work,'Zifang.iconset');
run('/usr/bin/swift',['scripts/make-icon.swift',iconset]);
const icon=path.join(work,'Zifang.icns');run('/usr/bin/iconutil',['-c','icns',iconset,'-o',icon]);
const bundles=await packager({dir:root,out:work,name:'Zifang',executableName:'Zifang',appBundleId:'cn.cocolian.zifang',appVersion:pkg.version,platform:'darwin',arch:'arm64',electronVersion:pkg.devDependencies.electron,prune:true,asar:false,icon,overwrite:false,ignore:name=>{
 const first=name.split('/').filter(Boolean)[0];
 return !!first&&!['package.json','src','renderer','node_modules'].includes(first)||name.includes('/.git/')||name.includes('/node_modules/.bin/');
},extendInfo:{CFBundleDisplayName:'子房 Zifang',NSHumanReadableCopyright:'Zifang personal office prototype'}});
const app=path.join(bundles[0],'Zifang.app');
// Ad-hoc local integrity signature; this is NOT an Apple Developer ID signature or notarization.
run('/usr/bin/codesign',['--force','--deep','--sign','-',app]);
run('/usr/bin/codesign',['--verify','--deep','--strict',app]);
const imageRoot=path.join(work,'image');await fs.mkdir(imageRoot);
await fs.cp(app,path.join(imageRoot,'Zifang.app'),{recursive:true,preserveTimestamps:true,verbatimSymlinks:true});
run('/usr/bin/codesign',['--verify','--deep','--strict',path.join(imageRoot,'Zifang.app')]);
await fs.symlink('/Applications',path.join(imageRoot,'Applications'));
await fs.writeFile(path.join(imageRoot,'安装说明.txt'),'子房 Zifang '+pkg.version+' · Apple Silicon\n\n将 Zifang.app 拖入 Applications 后启动，无需另装 Node、npm 或 OpenCode。\n这是内部测试版，仅做 ad-hoc 完整性签名，未做 Developer ID 签名或 Apple 公证；macOS 可能阻止打开。本安装包不会修改系统安全设置。\n真实文件任务尚未开放。聊天需在应用中填写自己的模型密钥，密钥仅在当前进程内存。\n');
const dmg=path.join(dist,`Zifang-${pkg.version}-mac-arm64.dmg`);
try{await fs.access(dmg);throw Error('Refusing to overwrite existing installer: '+dmg);}catch(e){if(e.code!=='ENOENT')throw e;}
run('/usr/bin/hdiutil',['create','-volname','Zifang','-srcfolder',imageRoot,'-format','UDZO',dmg]);
run('/usr/bin/hdiutil',['verify',dmg]);
const sha=createHash('sha256').update(await fs.readFile(dmg)).digest('hex');
await fs.writeFile(dmg+'.sha256',sha+'  '+path.basename(dmg)+'\n');
await fs.writeFile(path.join(dist,'latest-build.json'),JSON.stringify({version:pkg.version,arch:'arm64',app,dmg,sha256:sha,signing:'ad-hoc',notarized:false,sourceTreeDirty:execFileSync('/usr/bin/git',['status','--porcelain'],{encoding:'utf8'}).trim().length>0,sourceCommit:execFileSync('/usr/bin/git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()},null,2)+'\n');
console.log(JSON.stringify({app,dmg,sha256:sha,signing:'ad-hoc',notarized:false}));
