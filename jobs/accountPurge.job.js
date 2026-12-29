import User from '../models/user.model.js';
import Goal from '../models/goal.model.js';
import Milestone from '../models/milestone.model.js';
import Dream from '../models/dream.model.js';
import VisionBoard from '../models/visionBoard.model.js';
import AreaOfLife from '../models/areaOfLife.model.js';
import Notification from '../models/notification.model.js';
import ProgressSnapshot from '../models/progressSnapshot.model.js';
import UserBadge from '../models/userBadge.model.js';
import ActivityLog from '../models/activityLog.model.js';
import RefreshToken from '../models/refreshToken.model.js';
import DeviceToken from '../models/deviceToken.model.js';
import Otp from '../models/otp.model.js';
import { deleteFromCloudinary } from '../utils/cloudinary.js';
import { addDays } from '../utils/dateHelper.js';
import { ACCOUNT_RESTORE_DAYS } from '../constants/index.js';

// Permanently erases accounts whose restoration window has passed, with all
// personal data they own (records and uploaded images). Billing records held
// by Apple / Google / RevenueCat are outside this database and are retained
// by those providers under their own policies.
const purgeUser = async (user) => {
  const [boards, dreams] = await Promise.all([
    VisionBoard.find({ user: user._id }).select('coverImage.publicId').lean(),
    Dream.find({ user: user._id }).select('images.publicId').lean()
  ]);

  const publicIds = [
    user.avatar?.publicId,
    ...boards.map((b) => b.coverImage?.publicId),
    ...dreams.flatMap((d) => (d.images || []).map((img) => img.publicId))
  ].filter(Boolean);

  for (const publicId of publicIds) {
    await deleteFromCloudinary(publicId);
  }

  const byUser = { user: user._id };
  await Promise.all([
    Goal.deleteMany(byUser),
    Milestone.deleteMany(byUser),
    Dream.deleteMany(byUser),
    VisionBoard.deleteMany(byUser),
    AreaOfLife.deleteMany(byUser),
    Notification.deleteMany(byUser),
    ProgressSnapshot.deleteMany(byUser),
    UserBadge.deleteMany(byUser),
    ActivityLog.deleteMany(byUser),
    RefreshToken.deleteMany(byUser),
    DeviceToken.deleteMany(byUser),
    Otp.deleteMany({ email: user.email })
  ]);

  await User.deleteOne({ _id: user._id });
};

const runAccountPurge = async () => {
  const cutoff = addDays(new Date(), -ACCOUNT_RESTORE_DAYS);
  const users = await User.find({ isDeleted: true, deletedAt: { $ne: null, $lte: cutoff } });

  let purged = 0;
  for (const user of users) {
    try {
      await purgeUser(user);
      purged += 1;
    } catch (error) {
      console.error(`[cron] account-purge failed for ${user._id}:`, error.message);
    }
  }

  console.log(`[cron] account-purge permanently deleted ${purged} account(s)`);
  return purged;
};

export default runAccountPurge;
