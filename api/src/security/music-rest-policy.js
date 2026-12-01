// Public exports for music REST authorization.
export { isMusicTable, isMusicAdmin, isTrackStaff } from './music-rest-access.js';
export { getMusicReadScope } from './music-rest-read-policy.js';
export { assertMusicInsertRelation } from './music-rest-insert-relations.js';
export {
  TRACK_DELETE_PROTECTED_MESSAGE,
  markTrackDeleteError,
  assertMusicMutationAccess,
  applyMusicInsertOwnership,
  filterMusicMutationColumns,
  getMusicMutationScope,
} from './music-rest-write-policy.js';
