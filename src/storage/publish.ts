import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
/** Publish generated artifacts by rename; never follow or truncate a preexisting temporary file. */
export async function publishSnapshot(file:string,content:string):Promise<void>{
    const temp=file+'.'+randomUUID()+'.tmp';
    const fd=await fs.open(temp,'wx',0o600);
    try{
        try{await fd.writeFile(content,'utf8');}finally{await fd.close();}
        await fs.rename(temp,file);
    }finally{
        await fs.unlink(temp).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;});
    }
}
