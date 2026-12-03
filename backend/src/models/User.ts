import mongoose, { Schema, Document } from "mongoose";
import bcrypt from "bcryptjs";

export interface ISongEmbed {
  songId: string;
  title: string;
  artist: string;
  albumArt: string;
  duration: number;
  downloadUrl: { quality: string; url: string }[];
}

export const SongEmbedSchema = new Schema<ISongEmbed>(
  {
    songId: String,
    title: String,
    artist: String,
    albumArt: String,
    duration: Number,
    downloadUrl: [{ quality: String, url: String }],
  },
  { _id: false },
);

export interface IFollowedArtistEmbed {
  id: string;
  name: string;
  image?: string;
  followerCount?: string;
  followedAt?: Date;
}

export const FollowedArtistEmbedSchema = new Schema<IFollowedArtistEmbed>(
  {
    id: String,
    name: String,
    image: String,
    followerCount: String,
    followedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

export interface IUser extends Document {
  googleId?: string;
  email: string;
  username?: string;
  passwordHash?: string;
  authProvider: "google" | "local" | "both";
  isEmailVerified: boolean;
  emailVerificationToken?: string;
  passwordResetToken?: string;
  passwordResetExpiry?: Date;
  name: string;
  photoURL?: string;
  preferences: {
    languages: string[];
    eras: string[];
    moods: string[];
  };
  likedSongs: ISongEmbed[];
  followedArtists: IFollowedArtistEmbed[];
  totalListeningTime: number;
  totalSongsPlayed: number;
  onboardingComplete: boolean;
  seenAnnouncements: {
    announcementId: string;
    seenAt: Date;
  }[];
  lastSeenWhatsNewVersion: string;
  createdAt: Date;
  updatedAt: Date;
}

const UserSchema = new Schema<IUser>(
  {
    googleId: { type: String, unique: true, sparse: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    username: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
      minlength: 3,
      maxlength: 30,
      match: /^[a-zA-Z0-9_]+$/,
    },
    passwordHash: { type: String, select: false },
    authProvider: {
      type: String,
      enum: ["google", "local", "both"],
      default: "google",
    },
    isEmailVerified: { type: Boolean, default: false },
    emailVerificationToken: { type: String, select: false },
    passwordResetToken: { type: String, select: false, sparse: true, index: true },
    passwordResetExpiry: { type: Date, select: false },
    name: { type: String, required: true },
    photoURL: String,
    preferences: {
      languages: { type: [String], default: [] },
      eras: { type: [String], default: [] },
      moods: { type: [String], default: [] },
    },
    likedSongs: { type: [SongEmbedSchema], default: [] },
    followedArtists: { type: [FollowedArtistEmbedSchema], default: [] },
    totalListeningTime: { type: Number, default: 0 },
    totalSongsPlayed: { type: Number, default: 0 },
    onboardingComplete: { type: Boolean, default: false },
    seenAnnouncements: {
      type: [
        {
          announcementId: { type: String, required: true },
          seenAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    lastSeenWhatsNewVersion: { type: String, default: "" },
  },
  { timestamps: true },
);

// Strip googleId if falsy so a missing Google ID is stored as absent (not null)
// This prevents E11000 dup key errors on the unique googleId index
UserSchema.pre("validate", function (next) {
  if (!this.googleId) {
    this.set("googleId", undefined);
  }
  next();
});

// Hash password before save if modified
UserSchema.pre("save", async function (next) {
  if (!this.isModified("passwordHash") || !this.passwordHash) return next();
  const rounds = parseInt(process.env.BCRYPT_ROUNDS || "12");
  this.passwordHash = await bcrypt.hash(this.passwordHash, rounds);
  next();
});

export const User = mongoose.model<IUser>("User", UserSchema);
