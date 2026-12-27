import { Router } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import { RateLimiterMongo } from 'rate-limiter-flexible'
import { z } from 'zod'
import User from '../models/User.js'
import { hash, matches } from '../services/password.js'

const credentials = z
  .object({
    email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
    password: z
      .string()
      .max(128)
      .refine((p) => Array.from(p.normalize('NFC')).length >= 15),
  })
  .strict()
const handle = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_]{3,24}$/)
const registration = credentials.extend({
  username: handle,
  name: z.string().trim().min(1).max(60),
})
const dummy = await hash(randomUUID())
const profile = (user) => ({
  id: user.id,
  username: user.username,
  avatarVersion: user.avatarVersion,
  name: user.name,
  email: user.email,
})

export function auth(db, cookieName, disconnect) {
  const router = Router()
  const limit = new RateLimiterMongo({
    storeClient: db.getClient(),
    dbName: db.name,
    keyPrefix: 'authAttempts',
    points: 30,
    duration: 900,
  })

  const checks = new RateLimiterMongo({
    storeClient: db.getClient(),
    dbName: db.name,
    keyPrefix: 'usernameChecks',
    points: 100,
    duration: 60,
  })
  router.get('/username', async (req, res) => {
    try {
      await checks.consume(req.ip)
    } catch {
      return res.status(429).json({ error: 'Please try again later.' })
    }
    const parsed = handle.safeParse(req.query.value)
    if (!parsed.success)
      return res
        .status(400)
        .json({ error: 'Use 3–24 letters, numbers or underscores.' })
    const base = parsed.data
    const candidates = [
      base,
      ...Array.from(
        { length: 8 },
        () => base.slice(0, 19) + '_' + Math.floor(1000 + Math.random() * 9000),
      ),
    ]
    const taken = await User.distinct('username', {
      username: { $in: candidates },
    })
    res.json({
      available: !taken.includes(base),
      suggestion: candidates.find((x) => !taken.includes(x)),
    })
  })
  router.get('/me', async (req, res) => {
    const user =
      req.session.expiresAt > Date.now() &&
      req.session.uid &&
      (await User.findById(req.session.uid))
    if (!user) return res.status(401).json({ error: 'Please sign in.' })
    res.json(profile(user))
  })

  router.post(['/register', '/login'], async (req, res) => {
    const signup = req.path === '/register'
    const parsed = (signup ? registration : credentials).safeParse(req.body)
    try {
      await limit.consume('ip:' + req.ip)
      if (parsed.success) {
        const key = createHash('sha256').update(parsed.data.email).digest('hex')
        await limit.consume('account:' + key, 3)
      }
    } catch (error) {
      if (error instanceof Error) throw error
      res.set('Retry-After', String(Math.ceil(error.msBeforeNext / 1000)))
      return res
        .status(429)
        .json({ error: 'Too many attempts. Try again later.' })
    }
    if (!parsed.success)
      return res.status(400).json({
        error:
          'Check your details. Use a valid email and a password of 15–128 characters.',
      })
    const { email, password, name, username } = parsed.data
    if (signup) {
      try {
        await User.create({
          email,
          name,
          username,
          passwordHash: await hash(password),
        })
      } catch (error) {
        if (error.code !== 11000) throw error
        if (error.keyPattern?.username)
          return res
            .status(409)
            .json({ error: 'That username is taken. Choose another.' })
      }
      return res.sendStatus(204)
    }
    const user = await User.findOne({ email }).select('+passwordHash')
    const valid = await matches(password, user?.passwordHash ?? dummy)
    if (!valid || !user)
      return res.status(401).json({ error: 'Incorrect email or password.' })
    const previous = req.sessionID
    await new Promise((resolve, reject) =>
      req.session.regenerate((err) => (err ? reject(err) : resolve())),
    )
    disconnect(previous)
    req.session.uid = user.id
    req.session.expiresAt = Date.now() + req.session.cookie.maxAge
    await new Promise((resolve, reject) =>
      req.session.save((err) => (err ? reject(err) : resolve())),
    )
    res.json(profile(user))
  })

  router.post('/logout', (req, res, next) => {
    const id = req.sessionID
    req.session.destroy((error) => {
      if (error) return next(error)
      disconnect(id)
      res.clearCookie(cookieName, {
        path: '/',
        secure: req.secure,
        httpOnly: true,
      })
      res.sendStatus(204)
    })
  })
  return router
}
