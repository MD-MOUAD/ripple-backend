import { Types } from 'mongoose'
import { z } from 'zod'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import User from '../models/User.js'
import { Conversation, Message } from '../models/Chat.js'

const id = z.string().regex(/^[a-f0-9]{24}$/)
const target = z.strictObject({ chat: id })
const events = new RateLimiterMemory({ points: 120, duration: 10 })
const lookups = new RateLimiterMemory({ points: 15, duration: 60 })
const sends = new RateLimiterMemory({ points: 30, duration: 10 })
const room = (uid) => 'user:' + uid

export function attachChat(io, socket) {
  const uid = socket.request.session.uid
  socket.join(room(uid))

  // Only the authenticated user can subscribe to their own events.
  function handle(event, schema, run, limiter) {
    socket.on(event, async (payload, ack) => {
      if (typeof ack !== 'function') return
      try {
        await events.consume(uid)
        if (limiter) await limiter.consume(uid)
        const parsed = schema.safeParse(payload)
        if (!parsed.success) return ack({ error: 'Check your input.' })
        const session = await new Promise((resolve, reject) =>
          socket.request.sessionStore.get(
            socket.request.sessionID,
            (error, value) => (error ? reject(error) : resolve(value)),
          ),
        )
        if (
          !socket.connected ||
          session?.uid !== uid ||
          !(session.expiresAt > Date.now())
        )
          return socket.disconnect(true)
        const data = parsed.data
        let peer
        if (data.chat) {
          const conversation = await Conversation.findOne({
            _id: data.chat,
            members: uid,
          })
          if (!conversation) return ack({ error: 'Chat unavailable.' })
          peer = conversation.members
            .map(String)
            .find((member) => member !== uid)
        }
        ack(await run(data, peer))
      } catch (error) {
        ack({
          error: error.msBeforeNext
            ? 'Please slow down and try again.'
            : 'Could not complete request. Try again.',
        })
      }
    })
  }

  handle('chats', z.strictObject({}), async () => {
    const chats = await Conversation.aggregate([
      { $match: { members: new Types.ObjectId(uid) } },
      {
        $lookup: {
          from: 'messages',
          localField: '_id',
          foreignField: 'chat',
          pipeline: [
            { $sort: { _id: -1 } },
            { $limit: 1 },
            { $project: { text: 1, createdAt: 1, sender: 1, read: 1 } },
          ],
          as: 'latest',
        },
      },
      { $set: { last: { $first: '$latest' } } },
      { $sort: { 'last._id': -1, _id: -1 } },
      { $project: { members: 1, last: 1 } },
    ])
    await User.populate(chats, {
      path: 'members',
      model: User,
      select: 'name username avatarVersion',
    })
    return {
      chats: chats
        .map((c) => ({
          id: c._id,
          peer: c.members.find((m) => m.id !== uid),
          last: c.last,
        }))
        .filter((c) => c.peer && c.last),
    }
  })

  handle(
    'start',
    z.union([
      z.strictObject({
        email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
      }),
      z.strictObject({
        username: z
          .string()
          .toLowerCase()
          .regex(/^[a-z0-9_]{3,24}$/),
      }),
    ]),
    async (query) => {
      const peer = await User.findOne(query).select(
        'name username avatarVersion',
      )
      if (!peer || peer.id === uid)
        return { error: 'Enter another registered username or email.' }
      const members = [uid, peer.id].sort()
      const pair = members.join(':')
      const chat = await Conversation.findOneAndUpdate(
        { pair },
        { $setOnInsert: { members } },
        { upsert: true, returnDocument: 'after' },
      )
      return { id: chat.id, peer }
    },
    lookups,
  )

  handle(
    'history',
    target.extend({ before: id.optional() }),
    async ({ chat, before }) => {
      const messages = await Message.find({
        chat,
        ...(before && { _id: { $lt: before } }),
      })
        .sort({ _id: -1 })
        .limit(51)
        .lean()
      return {
        messages: messages.slice(0, 50).reverse(),
        more: messages.length > 50,
      }
    },
  )

  handle(
    'send',
    target.extend({
      text: z.string().trim().min(1).max(2000),
      clientId: z.uuid(),
    }),
    async ({ chat, text, clientId }, peer) => {
      const key = { chat, sender: uid, clientId }
      let message
      try {
        message = await Message.create({ ...key, text })
      } catch (error) {
        if (error.code !== 11000) throw error
        message = await Message.findOne(key)
        if (message?.text !== text) return { error: 'Message ID already used.' }
      }
      io.to(room(uid)).to(room(peer)).emit('message', message)
      return { message }
    },
    sends,
  )

  handle(
    'read',
    target.extend({ through: id }),
    async ({ chat, through }, peer) => {
      const result = await Message.updateMany(
        { chat, sender: peer, read: false, _id: { $lte: through } },
        { $set: { read: true } },
      )
      if (result.modifiedCount)
        io.to(room(uid))
          .to(room(peer))
          .emit('receipt', { chat, through, sender: peer })
      return { ok: true }
    },
  )
  handle('typing', target, async ({ chat }, peer) => {
    io.to(room(peer)).emit('typing', { chat })
    return { ok: true }
  })
}
