const extensionId = 'fdbfglmihpnlihlkfjndgpilgnochbcp';

export function chromeBridge(type,args={}) {
  if(location.origin!=='http://127.0.0.1:43877' || typeof globalThis.chrome?.runtime?.sendMessage!=='function') {
    return Promise.reject(new Error('请在常用 Chrome 打开本机工作台，并加载「内容助手 · X 标签页连接」扩展。'));
  }
  return new Promise((resolve,reject)=>{
    chrome.runtime.sendMessage(extensionId,{type,...args},result=>{
      if(chrome.runtime.lastError || !result) {
        reject(new Error('未连接 Chrome 扩展。请加载扩展，并在已登录的 X 标签页点击扩展图标授权。'));
      } else if(!result.ok) {
        const msg=result.error==='未知的扩展请求。'
          ? 'Chrome 当前运行的是旧版扩展（可能仍指向旧目录）。请打开 chrome://extensions，移除旧版后重新「加载已解压的扩展程序」并选择 /Users/ccc/Desktop/douyin_agent/chrome-extension（确认版本为 0.4.0），再到 X 标签页重新点击扩展图标授权。'
          : result.error;
        reject(new Error(msg));
      } else resolve(result.value);
    });
  });
}
