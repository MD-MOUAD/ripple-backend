import mongoose from 'mongoose'
const { Schema } = mongoose

const conversation = new Schema(
  {
    pair: { type: String, required: true, unique: true },
    members: [
      { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ],
  },
  { timestamps: true },
)

const message = new Schema(
  {
    chat: { type: Schema.Types.ObjectId, required: true, ref: 'Conversation' },
    sender: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    clientId: { type: String, required: true },
    text: { type: String, required: true, maxlength: 2000 },
    read: { type: Boolean, default: false },
  },
  { timestamps: true },
)
message.index({ chat: 1, _id: -1 })
message.index({ chat: 1, sender: 1, clientId: 1 }, { unique: true })
export const Conversation = mongoose.model('Conversation', conversation)
export const Message = mongoose.model('Message', message)
