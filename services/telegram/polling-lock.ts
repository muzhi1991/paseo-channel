// Bun's SQLite file locks are released by the OS, including after a crash.
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function lockPolling(stateDirectory: string, token: string) {
  const accounts = join(homedir(), '.cache', 'paseo-channel', 'telegram')
  for (const dir of [accounts, stateDirectory]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const account = createHash('sha256').update(token.split(':')[0]).digest('hex')
  const locks: Database[] = []
  try {
    for (const path of [join(accounts, account + '.sqlite'), join(stateDirectory, 'polling.sqlite')]) {
      const db = new Database(path, { create: true })
      locks.push(db)
      db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    }
    return locks
  } catch {
    for (const db of locks) db.close()
    throw Error('Telegram 机器人或状态目录已被占用，或锁文件不可写。请检查现有连接。')
  }
}
