/** Desktop control surface over any Transport (local Cua VM or E2B). */
import type { Transport } from './backend/types'

export class Vm {
  browserPid?: number
  browserProfile?: string
  constructor(readonly t: Transport) {}

  get id() {
    return this.t.id
  }
  get home() {
    return this.t.home
  }

  /** Run a shell command; never throws, returns stdout+stderr. */
  sh = (cmd: string, timeoutMs = 30_000) => this.t.sh(cmd, timeoutMs)

  x = (cmd: string, timeoutMs = 30_000) => this.sh(`DISPLAY=${this.t.display} ${cmd}`, timeoutMs)

  click = (x: number, y: number) => (this.t.click ? this.t.click(x, y).then(() => '') : this.x(`xdotool mousemove ${x} ${y} click 1`))
  key = (k: string) => (this.t.key ? this.t.key(k).then(() => '') : this.x(`xdotool key --clearmodifiers ${k}`))
  type = (text: string) =>
    this.t.typeText ? this.t.typeText(text).then(() => '') : this.x(`xdotool type --clearmodifiers --delay 20 -- ${JSON.stringify(text)}`)

  /**
   * Type a secret without it appearing in a command line, process list or log.
   * The value goes over the file channel, is typed, then the file is shredded.
   */
  async typeSecret(value: string) {
    if (this.t.typeText) throw new Error('typing a secret is only supported on the Linux computers')
    const path = `${this.home}/.s${Math.random().toString(36).slice(2)}`
    await this.t.writeFile(path, value)
    await this.x(`xdotool type --clearmodifiers --delay 20 -- "$(cat ${path})"`, 60_000)
    await this.sh(`shred -u ${path} 2>/dev/null || rm -f ${path}`)
  }

  /** Press at one point, move in steps, release at another. Steps matter: apps
   *  that listen for mousemove ignore a jump from press straight to release. */
  async drag(x1: number, y1: number, x2: number, y2: number, steps = 24) {
    if (this.t.drag) return this.t.drag(x1, y1, x2, y2).then(() => '')
    const moves: string[] = []
    for (let i = 1; i <= steps; i++) {
      moves.push(
        `mousemove ${Math.round(x1 + ((x2 - x1) * i) / steps)} ${Math.round(y1 + ((y2 - y1) * i) / steps)} sleep 0.02`,
      )
    }
    return this.x(
      `xdotool mousemove ${x1} ${y1} sleep 0.1 mousedown 1 sleep 0.1 ${moves.join(' ')} sleep 0.1 mouseup 1`,
      60_000,
    )
  }

  screenshot = () => this.t.screenshot()
  writeFile = (path: string, data: string | Uint8Array | ArrayBuffer) => this.t.writeFile(path, data)
  readFile = (path: string) => this.t.readFile(path)

  async saveShot(file: string) {
    await Bun.write(file, await this.screenshot())
    return file
  }
}
