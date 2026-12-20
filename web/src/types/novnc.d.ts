declare module '@novnc/novnc' {
  export interface RfbOptions {
    credentials?: { username?: string; password?: string; target?: string }
    shared?: boolean
    repeaterID?: string
    wsProtocols?: string[]
  }

  export default class RFB {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: RfbOptions)
    scaleViewport: boolean
    resizeSession: boolean
    clipViewport: boolean
    viewOnly: boolean
    focusOnClick: boolean
    background: string
    qualityLevel: number
    compressionLevel: number
    disconnect(): void
    focus(): void
    blur(): void
    sendCtrlAltDel(): void
    sendCredentials(credentials: { username?: string; password?: string; target?: string }): void
    clipboardPasteFrom(text: string): void
    addEventListener(type: string, listener: (ev: CustomEvent) => void): void
    removeEventListener(type: string, listener: (ev: CustomEvent) => void): void
  }
}
