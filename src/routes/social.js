import express from 'express'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import sharp from 'sharp'
import { z } from 'zod'
import User from '../models/User.js'
import { Link, Post } from '../models/Social.js'

const id = z.string().regex(/^[a-f0-9]{24}$/)
const fields = 'name username avatarVersion'
const profileDetails = z.strictObject({
  bio: z.string().trim().max(160),
  location: z.string().trim().max(80),
  birthday: z.union([
    z.literal(''),
    z.iso
      .date()
      .refine(
        (date) =>
          date >= '0001-01-01' && date <= new Date().toISOString().slice(0, 10),
      ),
  ]),
})
const pair = (a, b) => [a, b].sort().join(':')
const other = (edge, uid) =>
  String(edge.from) === uid ? String(edge.to) : String(edge.from)
async function friends(uid) {
  const links = await Link.find({
    accepted: true,
    $or: [{ from: uid }, { to: uid }],
  }).lean()
  return links.map((edge) => other(edge, uid))
}
async function allowed(uid, author) {
  return (
    uid === String(author) ||
    (await Link.exists({ pair: pair(uid, String(author)), accepted: true }))
  )
}
const invalid = (res) => res.status(400).json({ error: 'Invalid request.' })
const missing = (res) =>
  res.status(404).json({ error: 'Unavailable. Refresh and try again.' })

async function processImage(encoded, avatar = false) {
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > 4194304) throw Error()
  const source = sharp(bytes, { limitInputPixels: 25000000 })
  const meta = await source.metadata()
  if (!['jpeg', 'png', 'webp'].includes(meta.format) || meta.pages > 1)
    throw Error()

  const size = avatar
    ? { width: 320, height: 320, fit: 'cover' }
    : { width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }
  return source.rotate().resize(size).webp({ quality: 85 }).toBuffer()
}
function imageError(res) {
  return res.status(400).json({
    error: 'Choose a still JPEG, PNG or WebP under 4 MB and 25 megapixels.',
  })
}

export function social(io) {
  const router = express.Router()
  const limit = new RateLimiterMemory({ points: 180, duration: 60 })
  router.use(async (req, res, next) => {
    if (!req.session.uid || !(req.session.expiresAt > Date.now()))
      return res.status(401).json({ error: 'Sign in again.' })
    req.uid = req.session.uid
    try {
      await limit.consume(req.uid, req.method === 'POST' ? 5 : 1)
    } catch {
      return res
        .status(429)
        .json({ error: 'Please wait a minute and try again.' })
    }
    next()
  })
  router.post('/avatar', express.json({ limit: '6mb' }), async (req, res) => {
    const parsed = z
      .strictObject({ image: z.string().min(1).max(5600000).nullable() })
      .safeParse(req.body)
    if (!parsed.success) return invalid(res)
    const avatarVersion = parsed.data.image ? crypto.randomUUID() : null
    let update = { $unset: { avatar: 1, avatarVersion: 1 } }
    if (avatarVersion) {
      try {
        update = {
          $set: {
            avatar: await processImage(parsed.data.image, true),
            avatarVersion,
          },
        }
      } catch {
        return imageError(res)
      }
    }
    const result = await User.updateOne({ _id: req.uid }, update)
    if (!result.matchedCount) return missing(res)
    res.json({ avatarVersion })
  })
  router.get('/avatar/:id', async (req, res) => {
    if (!id.safeParse(req.params.id).success) return invalid(res)
    const user = await User.findById(req.params.id).select('avatar')
    if (!user?.avatar) return missing(res)
    res.type('image/webp').send(user.avatar)
  })
  router.get('/people', async (req, res) => {
    const uid = req.uid
    const q = req.query.q ?? ''
    if (typeof q !== 'string' || q.length > 60) return invalid(res)
    const edges = await Link.find({ $or: [{ from: uid }, { to: uid }] }).lean()
    const states = new Map(
      edges.map((edge) => [
        other(edge, uid),
        edge.accepted
          ? 'friend'
          : String(edge.from) === uid
            ? 'sent'
            : 'received',
      ]),
    )
    const ids = [...states.keys()].filter((k) => states.get(k) === 'friend')
    const mutual = new Map()
    const links = await Link.find({
      accepted: true,
      $or: [{ from: { $in: ids } }, { to: { $in: ids } }],
    }).lean()
    for (const edge of links) {
      for (const key of [String(edge.from), String(edge.to)]) {
        if (key !== uid && states.get(key) !== 'friend')
          mutual.set(key, (mutual.get(key) || 0) + 1)
      }
    }
    const suggestions = [...mutual.keys()]
      .filter((k) => !states.has(k))
      .sort((a, b) => mutual.get(b) - mutual.get(a))
      .slice(0, 15)
    const term = new RegExp(RegExp.escape(q.trim().replace(/^@/, '')), 'i')
    const users = await User.find(
      q
        ? { _id: { $ne: uid }, $or: [{ name: term }, { username: term }] }
        : { _id: { $in: [...states.keys(), ...suggestions] } },
    )
      .select(fields)
      .sort({ username: 1 })
      .limit(q ? 30 : 0)
    res.json(
      users
        .map((u) => ({
          ...u.toObject(),
          state: states.get(u.id) || 'none',
          mutual: mutual.get(u.id) || 0,
        }))
        .sort((a, b) => b.mutual - a.mutual),
    )
  })
  router.post('/friends', express.json({ limit: '1kb' }), async (req, res) => {
    const parsed = z
      .strictObject({
        user: id,
        action: z.enum(['request', 'accept', 'decline', 'cancel', 'remove']),
      })
      .safeParse(req.body)
    if (!parsed.success) return invalid(res)
    const { user, action } = parsed.data
    const uid = req.uid
    if (uid === user || !(await User.exists({ _id: user }))) return invalid(res)
    const key = pair(uid, user)
    if (action === 'request') {
      try {
        await Link.create({ pair: key, from: uid, to: user })
      } catch (e) {
        if (e.code !== 11000) throw e
        return res.status(409).json({ error: 'Already connected or pending.' })
      }
    } else {
      const filter = { pair: key, accepted: action === 'remove' }
      if (action !== 'remove') filter[action === 'cancel' ? 'from' : 'to'] = uid
      const result =
        action === 'accept'
          ? await Link.findOneAndUpdate(filter, { accepted: true })
          : await Link.findOneAndDelete(filter)
      if (!result) return missing(res)
    }
    io.to('user:' + uid)
      .to('user:' + user)
      .emit('social')
    res.sendStatus(204)
  })
  router.post('/profile', express.json({ limit: '4kb' }), async (req, res) => {
    const parsed = profileDetails.safeParse(req.body)
    if (!parsed.success)
      return res
        .status(400)
        .json({
          error:
            'Check the field lengths and enter a valid birthday that is not in the future.',
        })
    const result = await User.updateOne(
      { _id: req.uid },
      { $set: parsed.data },
      { runValidators: true },
    )
    if (!result.matchedCount) return missing(res)
    res.json(parsed.data)
  })
  router.get('/profile/:id', async (req, res) => {
    const key = req.params.id
    if (!id.safeParse(key).success) return invalid(res)
    const edge = await Link.findOne({ pair: pair(req.uid, key) })
    const visible = [fields, 'bio']
    if (key === req.uid || edge?.accepted) visible.push('location')
    if (key === req.uid) visible.push('birthday')
    const user = await User.findById(key).select(visible.join(' ')).lean()
    if (!user) return missing(res)
    res.json({
      ...user,
      state:
        key === req.uid
          ? 'self'
          : !edge
            ? 'none'
            : edge.accepted
              ? 'friend'
              : String(edge.from) === req.uid
                ? 'sent'
                : 'received',
      count: (await friends(key)).length,
    })
  })
  router.post('/posts', express.json({ limit: '6mb' }), async (req, res) => {
    const parsed = z
      .strictObject({
        text: z.string().trim().max(2000),
        image: z.string().max(5600000).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success || (!parsed.data.text && !parsed.data.image))
      return invalid(res)
    let image
    if (parsed.data.image) {
      try {
        image = await processImage(parsed.data.image)
      } catch {
        return imageError(res)
      }
    }
    await Post.create({
      author: req.uid,
      text: parsed.data.text,
      image,
      hasImage: !!image,
    })
    res.sendStatus(204)
  })
  router.get('/posts', async (req, res) => {
    const { author, before } = req.query
    if (
      (author && !id.safeParse(author).success) ||
      (before && !id.safeParse(before).success)
    )
      return invalid(res)
    if (author && !(await allowed(req.uid, author))) return res.json([])
    const posts = await Post.find({
      author: author || { $in: [req.uid, ...(await friends(req.uid))] },
      ...(before && { _id: { $lt: before } }),
    })
      .sort({ _id: -1 })
      .limit(12)
      .populate('author', fields)
      .lean()
    res.json(
      posts.map(({ likes, ...post }) => ({
        ...post,
        likes: likes.length,
        liked: likes.some((k) => String(k) === req.uid),
      })),
    )
  })
  router.get('/posts/:id/likes', async (req, res) => {
    if (!id.safeParse(req.params.id).success) return invalid(res)
    const post = await Post.findById(req.params.id).select('author likes')
    if (!post || !(await allowed(req.uid, post.author))) return missing(res)
    await post.populate('likes', fields)
    res.json(post.likes.reverse())
  })
  router.get('/posts/:id/image', async (req, res) => {
    if (!id.safeParse(req.params.id).success) return invalid(res)
    const post = await Post.findById(req.params.id).select('author +image')
    if (!post?.image || !(await allowed(req.uid, post.author)))
      return missing(res)
    res.type('image/webp').send(post.image)
  })
  router.post('/posts/:id/:action', async (req, res) => {
    const { id: key, action } = req.params
    if (!id.safeParse(key).success) return invalid(res)
    if (action === 'delete') {
      if (!(await Post.findOneAndDelete({ _id: key, author: req.uid })))
        return missing(res)
    } else {
      if (!['like', 'unlike'].includes(action)) return invalid(res)
      const post = await Post.findById(key)
      if (!post || !(await allowed(req.uid, post.author))) return missing(res)
      await Post.updateOne(
        { _id: key },
        { [action === 'like' ? '$addToSet' : '$pull']: { likes: req.uid } },
      )
    }
    res.sendStatus(204)
  })
  return router
}
