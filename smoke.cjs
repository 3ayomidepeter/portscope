const {app,BrowserWindow}=require('electron')
require('./main.cjs')
app.whenReady().then(async()=>{
 const w=BrowserWindow.getAllWindows()[0]
 w.webContents.once('did-finish-load',async()=>{
 try {
 console.log(await w.webContents.executeJavaScript(`(async()=>{
 if(!window.portScope)throw Error("no bridge")
 for(const action of ['connect','VERSION','PING','drop','connect','VERSION']){
 const b=document.querySelector('[data-action="'+action+'"]')
 if(b.disabled) throw Error(action)
 await b.onclick()
 }
 return document.body.innerText
 })()`))
 app.exit(0)
 }catch(e){console.error(e);app.exit(1)}
 })
})
