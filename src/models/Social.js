import mongoose from 'mongoose'
const { Schema } = mongoose
const user = {
  type: Schema.Types.ObjectId,
  ref: 'User',
  required: true,
  index: true,
}
export const Link = mongoose.model(
  'Link',
  new Schema(
    {
      pair: { type: String, required: true, unique: true },
      from: user,
      to: user,
      accepted: { type: Boolean, default: false },
    },
    { timestamps: true },
  ),
)
const post = new Schema(
  {
    author: user,
    text: { type: String, maxlength: 2000 },
    image: { type: Buffer, select: false },
    hasImage: Boolean,
    likes: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  },
  { timestamps: true },
)
post.index({ author: 1, _id: -1 })
export const Post = mongoose.model('Post', post)
