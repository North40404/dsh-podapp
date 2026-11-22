// 预加载脚本：把"本机文件目录"能力暴露给界面。
//
// 界面运行在无 node 权限的渲染进程里，写不了磁盘。
// 这里通过 contextBridge 只暴露最小的一组文件操作，不给任意读写能力。

const { contextBridge, ipcRenderer } = require('electron')

// 诊断：让主进程记一条日志，确认 preload 真的被执行了
try {
  ipcRenderer.send('pod:preload-ok')
} catch {
  // 发送失败时不影响后续
}

contextBridge.exposeInMainWorld('podShell', {
  files: {
    /** 保存一份文件；data 是 Uint8Array。 */
    save: (id, name, mime, data) => ipcRenderer.invoke('pod:files-save', { id, name, mime, data }),
    /** 读回一份文件：{ id, name, mime, size, data } 或 null。 */
    get: (id) => ipcRenderer.invoke('pod:files-get', id),
    /** 列出全部：{ id, name, mime, size, savedAt }[]。 */
    list: () => ipcRenderer.invoke('pod:files-list'),
    /** 删除一份。 */
    remove: (id) => ipcRenderer.invoke('pod:files-remove', id),
    /** 清空目录。 */
    clear: () => ipcRenderer.invoke('pod:files-clear'),
    /** 目录绝对路径，用于界面展示。 */
    dir: () => ipcRenderer.invoke('pod:files-dir'),
    /** 在资源管理器里打开目录。 */
    reveal: () => ipcRenderer.invoke('pod:files-reveal'),
  },
})
