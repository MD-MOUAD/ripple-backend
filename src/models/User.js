import mongoose from 'mongoose'

export default mongoose.model(
  'User',
  new mongoose.Schema(
    {
      username: {
        type: String,
        lowercase: true,
        unique: true,
        sparse: true,
        required: true,
        match: /^[a-z0-9_]{3,24}$/,
      },
      name: { type: String, required: true, maxlength: 60 },
      email: { type: String, required: true, unique: true },
      avatar: { type: Buffer, select: false },
      avatarVersion: String,
      bio: { type: String, maxlength: 160, select: false },
      location: { type: String, maxlength: 80, select: false },
      birthday: { type: String, select: false },
      passwordHash: { type: String, required: true, select: false },
    },
    { timestamps: true },
  ),
)
