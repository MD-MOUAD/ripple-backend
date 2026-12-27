import { argon2, randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(argon2)
async function digest(password, salt) {
  return derive('argon2id', {
    message: Buffer.from(password.normalize('NFC')),
    nonce: Buffer.from(salt, 'hex'),
    memory: 19456,
    passes: 2,
    parallelism: 1,
    tagLength: 32,
  })
}

export async function hash(password) {
  const salt = randomBytes(16).toString('hex')
  return salt + ':' + (await digest(password, salt)).toString('hex')
}

export async function matches(password, stored) {
  const [salt, key] = stored.split(':')
  return timingSafeEqual(await digest(password, salt), Buffer.from(key, 'hex'))
}
