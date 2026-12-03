import { getMentionTargetId } from "../../../dist/backend/modules/conversation/domain/mentionTargets.js"
import { safeTruncateUnicode } from "../../../dist/backend/modules/models/domain/unicodeText.js"
import { enrichBilibiliMessageSegments, formatBilibiliHistoryLinks, formatBilibiliHistoryText } from "../../../dist/backend/modules/media/infrastructure/bilibiliMessage.js"
import { enrichDouyinMessageSegments, formatDouyinHistoryLinks, formatDouyinHistoryText } from "./douyinMessage.js"
import { enrichYoutubeMessageSegments, formatYoutubeHistoryLinks, formatYoutubeHistoryText } from "../../../dist/backend/modules/media/infrastructure/youtubeMessage.js"
import { enrichPixivMessageSegments, formatPixivHistoryLinks, formatPixivHistoryText } from "../../../dist/backend/modules/media/infrastructure/pixivMessage.js"
import { qqFaceText } from "../../../dist/backend/modules/platform/domain/qqFaceTable.js"
import { KeyedSerialQueue } from "../../../dist/backend/modules/messaging/infrastructure/keyedSerialQueue.js"

import { createArchiveManagerClass } from '../../../dist/backend/modules/messaging/infrastructure/messageArchive.js'
export const MessageArchiveManager = createArchiveManagerClass({
 getMentionTargetId, safeTruncateUnicode,
 enrichBilibiliMessageSegments, enrichDouyinMessageSegments, enrichYoutubeMessageSegments, enrichPixivMessageSegments,
 formatBilibiliHistoryLinks, formatBilibiliHistoryText, formatDouyinHistoryLinks, formatDouyinHistoryText,
 formatYoutubeHistoryLinks, formatYoutubeHistoryText, formatPixivHistoryLinks, formatPixivHistoryText, qqFaceText,
 queue: new KeyedSerialQueue(), defaultLogger: globalThis.logger, defaultRedis: globalThis.redis
})
export const messageArchiveManager = new MessageArchiveManager()
