import ts from 'typescript';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTree } from './check-boundaries.mjs';

export const baselineCommit = 'a93265cd94e2307504dad11d26351cf954cfc071';
export const baselinePath = 'docs/architecture/migrations/source-baseline.json';
export const migrations = [
  { legacy: 'scripts/import-knowledge.js', implementation: 'src/scripts/importKnowledge.ts', kind: 'composition', reviewedSha256: 'f2ca3715699d58225b2d0270652e5835a3a899d44786b01f7e4f5dc3d3219852' },
  { legacy: 'scripts/wipe-legacy-memory.js', implementation: 'src/scripts/wipeLegacyMemory.ts' },
  { legacy: 'scripts/backfillBilibiliRecords.mjs', implementation: 'src/scripts/backfillBilibiliRecords.ts', kind: 'composition', reviewedSha256: 'dcb5ccb961ff0f5636cb54f79e1652ed1f0c5fd00a0a5bdd54a58d016da5b5ac' },
  { legacy: 'scripts/enableExcelWorkbookTool.mjs', implementation: 'src/scripts/enableExcelWorkbookTool.ts', kind: 'composition', reviewedSha256: 'cb00b602303e4d73eba3ea0a9bfc90a67dba8d7c47cfab8dc448c9bf2a7f15ba' },
  { legacy: 'scripts/turn-trace-report.mjs', implementation: 'src/scripts/turnTraceReport.ts', kind: 'composition', reviewedSha256: '05f9162c9022ebd16c881ccef8b87dabcea45a526f165aaae05066a3ddef7e14' },
  {"legacy": "console/lib/frontendStatic.js", "implementation": "src/modules/platform/infrastructure/console/frontendStatic.ts", "kind": "composition", "reviewedSha256": "e19a94ad28815bdd157e667dec8d1299fa5793adee90eae85a816b07a0635f9d"},
  {"legacy": "console/lib/redisClient.js", "implementation": "src/modules/platform/infrastructure/console/redisClient.ts", "kind": "composition", "reviewedSha256": "20c0b28b75c83c35a2cca3de0154ebaa2c8a51a8dfbe3c749ba185df43474804"},
  {"legacy": "console/server.js", "implementation": "src/modules/platform/infrastructure/console/consoleServer.ts", "kind": "composition", "reviewedSha256": "bd878a2d41cb3d410ec34646c6051dcd9f4291d329afdf7146a8ea12be228973"},
  {"legacy": "utils/commandsWebApp.js", "implementation": "src/modules/platform/infrastructure/console/commandsWebApp.ts", "kind": "composition", "reviewedSha256": "793478290013499c695e9c79af0f0663d8fd9cd1af5aa49f566dea5b05f69bc4"},
  {"legacy": "utils/observeWebApp.js", "implementation": "src/modules/platform/infrastructure/console/observeWebApp.ts", "kind": "composition", "reviewedSha256": "237bdaa08d4504ed4c3ec8995549c845500fae2ad8942143383608960149aa36"},
  {"legacy": "utils/qzoneWebApp.js", "implementation": "src/modules/platform/infrastructure/console/qzoneWebApp.ts", "kind": "composition", "reviewedSha256": "f33084b5523ec24cfbeef8886ffaae8831dd577afabfb715b6d58a5495b846a5"},
  {"legacy": "apps/test.js", "implementation": "src/modules/host/infrastructure/chatPlugin.ts", "kind": "composition", "reviewedSha256": "877e53bfce6974ee24f759ea2bbb3be982e61b049e9f595dc7d4244591d863ca"},
  {"legacy": "apps/CommandHelp.js", "implementation": "src/modules/host/infrastructure/CommandHelp.ts", "kind": "composition", "reviewedSha256": "4eac7fb7e2a046effce61056a45773b65fc4a15548d0f0eb82fbfd6312bb9625"},
  {"legacy": "apps/MessageManager.js", "implementation": "src/modules/host/infrastructure/MessageRecordPlugin.ts", "kind": "composition", "reviewedSha256": "22df702f7de8bc4bcd9a699b4f5e072e4113cde10ab70e42273e739126eedbe3"},
  {"legacy": "apps/ThinkingForward.js", "implementation": "src/modules/host/infrastructure/ThinkingForward.ts", "kind": "composition", "reviewedSha256": "709c928d5c6176687c323f3a66e264ceb330b0e5c068a9af61b4514a3dc42756"},
  {"legacy": "apps/qqinfo1.js", "implementation": "src/modules/host/infrastructure/qqinfoApp.ts", "kind": "composition", "reviewedSha256": "fa6aae82ea4d5f79129d1eafe9b8d3577d67f4628063769c722705ba6b4094aa"},
  {"legacy": "model/friends.js", "implementation": "src/modules/host/infrastructure/friendsModel.ts", "kind": "composition", "reviewedSha256": "7ebe66701263c5305be9c054b8d8f1be62bcab711badc58ed60b6318dbfc7843"},
  {"legacy": "model/qqinfo.js", "implementation": "src/modules/host/infrastructure/qqinfoModel.ts", "kind": "composition", "reviewedSha256": "8e8e2f01d98a0a3fb421845180c4d6892bffe4dfa52d6db854d3e26fe717614b"},
  {"legacy": "apps/lib/adminCommands.js", "implementation": "src/modules/platform/infrastructure/admin/adminCommands.ts", "kind": "composition", "reviewedSha256": "06be6bac3e129aaa8cf252411a0520addd502448354f1e9070ec11daee7e8d24"},
  {"legacy": "apps/obsLogQuery.js", "implementation": "src/modules/platform/infrastructure/admin/obsLogQuery.ts", "kind": "composition", "reviewedSha256": "6e436d3f2209058bbb05fb3074e75127c47aa1ed1a6ff0fb5d1972f4907eb4ac"},
  {"legacy": "apps/update.js", "implementation": "src/modules/platform/infrastructure/admin/update.ts", "kind": "composition", "reviewedSha256": "09ac1194497fe983bbce27259973220c3477cbcc2b83945e0256a1040744c19c"},
  {"legacy": "utils/obsLog.js", "implementation": "src/modules/platform/infrastructure/admin/obsLog.ts", "kind": "composition", "reviewedSha256": "a091e3a3169943239a51818e5e88975cce4b802bdc4e92440537e4e8daad6421"},
  {"legacy": "utils/guobaJumpLink.js", "implementation": "src/modules/platform/infrastructure/admin/guobaJumpLink.ts", "kind": "composition", "reviewedSha256": "6ef43069319508914a6fe5ccfb8de7b17848de0a9df660ce3dbe9f19c5109c83"},
  {"legacy": "utils/guobaLoginTrust.js", "implementation": "src/modules/platform/infrastructure/admin/guobaLoginTrust.ts", "kind": "composition", "reviewedSha256": "233fb78a2705fb5d86927077eeae47785c0640eba898eb8d81fd393450ae4653"},
  {"legacy": "utils/backendArtifactGuard.js", "implementation": "src/modules/platform/infrastructure/admin/backendArtifactGuard.ts", "kind": "composition", "reviewedSha256": "11d149fcad5907b551152e705f1a13900be5a661022675f7c3a34069a035b632"},
  {"legacy": "utils/pluginBridge.js", "implementation": "src/modules/platform/infrastructure/admin/pluginBridge.ts"},
  {"legacy": "utils/pluginUpdateBuild.js", "implementation": "src/modules/platform/infrastructure/admin/pluginUpdateBuild.ts"},
  {"legacy": "models/Guoba/pluginInfo.js", "implementation": "src/modules/platform/infrastructure/admin/pluginInfo.ts"},
  {"legacy": "models/Guoba/index.js", "implementation": "src/modules/platform/infrastructure/admin/pluginInfo.ts", "kind": "composition", "reviewedSha256": "402ce01a78d425db2d21c6a8205edbfb3d48eb2acf010b1d361e607a41a2e459"},
  {"legacy": "dependence/dependencies.js", "implementation": "src/modules/toolSupport/infrastructure/messageGenerator.ts", "kind": "composition", "reviewedSha256": "399c800b1a7587410cd423ae268ac3a2fe6813078658bab7bce8f2494d608a8d", "additionalImplementations": ["src/modules/rendering/infrastructure/preview.ts", "src/modules/media/infrastructure/bilibilivideoanalysis.ts"]},
  { legacy: 'domains/group-admin/guardDecrease.js', implementation: 'src/modules/groupAdmin/infrastructure/guardDecrease.ts', kind: 'composition', reviewedSha256: 'f6e1082471f7c47324a0bc5ad2d19ea792feb55f52e8b8a9748bb314178d9557' },
  { legacy: 'domains/group-admin/guardMessage.js', implementation: 'src/modules/groupAdmin/infrastructure/guardMessage.ts', kind: 'composition', reviewedSha256: '3653a2d3799ff75b262209bd109d0a8cf83cfc3dacc82c8f8f020919a6d5b52b' },
  { legacy: 'domains/group-admin/guardIncrease.js', implementation: 'src/modules/groupAdmin/infrastructure/guardIncrease.ts', kind: 'composition', reviewedSha256: '67e709a461894fb495b06cae078899e8d333335be7ec36a38f2c73ba06ef20ea' },
  { legacy: 'domains/group-admin/noticeDecrease.js', implementation: 'src/modules/groupAdmin/infrastructure/noticeDecrease.ts', kind: 'composition', reviewedSha256: 'bcec742adf0f772091cd67edfe95f50789f0f422cd3a0cb8478cdd7ad8ce8348' },
  { legacy: 'domains/group-admin/noticeIncrease.js', implementation: 'src/modules/groupAdmin/infrastructure/noticeIncrease.ts', kind: 'composition', reviewedSha256: '8b984225fbbf9a308b48030e14d5efb9d900d85c5cacbb3601f01bc4025a2414' },
  { legacy: 'domains/group-admin/groupGuardQuestion.js', implementation: 'src/modules/groupAdmin/domain/groupGuardQuestion.ts' },
  { legacy: 'domains/group-admin/groupModerationRules.js', implementation: 'src/modules/groupAdmin/domain/groupModerationRules.ts' },
  { legacy: 'domains/group-admin/GroupNoticeManager.js', implementation: 'src/modules/groupAdmin/infrastructure/GroupNoticeManager.ts', kind: 'composition', reviewedSha256: 'cb763f86fa203ec9bc8d454af398cf0b2c18608eabae3f208527e5fe63f12af0' },
  { legacy: 'domains/group-admin/GroupModerationManager.js', implementation: 'src/modules/groupAdmin/infrastructure/GroupModerationManager.ts', kind: 'composition', reviewedSha256: 'aceae8d0c975f78d0e507842a5abf955e984e9fbfed70fc87cbfc36181b53b92' },
  { legacy: 'domains/group-admin/moderationMessage.js', implementation: 'src/modules/groupAdmin/infrastructure/moderationMessage.ts', kind: 'composition', reviewedSha256: '25f11cd3be7c213eec004adbe07d6c0b6b1ceaa26db5b3acf9da46c2abf5f8b1' },
  { legacy: 'domains/group-admin/adCorpusStore.js', implementation: 'src/modules/groupAdmin/infrastructure/adCorpusStore.ts', kind: 'composition', reviewedSha256: 'b132dfd8eb7f9bd67a62c6fa39d75b54d9ed37de9e560c878373ebb0960fa7c8' },
  { legacy: 'domains/group-admin/GroupGuardManager.js', implementation: 'src/modules/groupAdmin/infrastructure/GroupGuardManager.ts', kind: 'composition', reviewedSha256: '082720d14a72f6c4cbb7c6a0cbed32f59f860d06a72a976fc838199e124ac2e6' },
  { legacy: 'functions/functions_tools/JinyanTool.js', implementation: 'src/modules/qqTools/infrastructure/JinyanTool.ts', kind: 'composition', reviewedSha256: '41c5b93b292cee9e11a8092a3c8bb94541b87671154236546f4dbf3cf0604ce4' },
  { legacy: 'functions/functions_tools/PokeTool.js', implementation: 'src/modules/qqTools/infrastructure/PokeTool.ts', kind: 'composition', reviewedSha256: 'ed6cd275371c27c758329bfff52b2cd6b2e4438a7a0b8d88d2283999163679c3' },
  { legacy: 'functions/functions_tools/GrabRedBagTool.js', implementation: 'src/modules/qqTools/infrastructure/GrabRedBagTool.ts', kind: 'composition', reviewedSha256: 'a6ffdd0eb1dbe591b106ee4d797f67b72cdbfb40606164ec6915af39c4ef1f4a' },
  { legacy: 'functions/functions_tools/SendGiftTool.js', implementation: 'src/modules/qqTools/infrastructure/SendGiftTool.ts', kind: 'composition', reviewedSha256: 'ed6bc03ba784704b10c951e4d894f9a8bdf9d26444a2d2ae6d8baafe059d8214' },
  { legacy: 'functions/functions_tools/ChangeCardTool.js', implementation: 'src/modules/qqTools/infrastructure/ChangeCardTool.ts', kind: 'composition', reviewedSha256: '7234b04beaeb5cf71e686f580ba702ab565767e536650abf5d23145c86840451' },
  { legacy: 'functions/functions_tools/LikeTool.js', implementation: 'src/modules/qqTools/infrastructure/LikeTool.ts', kind: 'composition', reviewedSha256: 'e6b86ecc046e13f1f8a9f561cac91b992eff3a7ecfc2237eedf9186778926cef' },
  { legacy: 'functions/functions_tools/MemberInfoTool.js', implementation: 'src/modules/qqTools/infrastructure/MemberInfoTool.ts', kind: 'composition', reviewedSha256: '7d574611c96f3086f3d8dae7a4dd36b0e87546dec6eb9380bab3356594f6b14e' },
  { legacy: 'functions/functions_tools/MentionAdminsTool.js', implementation: 'src/modules/qqTools/infrastructure/MentionAdminsTool.ts', kind: 'composition', reviewedSha256: '38674a15b5cb1d7b391ae937ccf96b2fd1b41c7d0b6e814ae3477cb2d2371619' },
  { legacy: 'functions/functions_tools/MentionMembersTool.js', implementation: 'src/modules/qqTools/infrastructure/MentionMembersTool.ts', kind: 'composition', reviewedSha256: '637fa3f6242995bd7c38a2da1dca939faa0b02fc5861e58d96cc0f0535df6b98' },
  { legacy: 'functions/functions_tools/QQZoneTool.js', implementation: 'src/modules/qqTools/infrastructure/QQZoneTool.ts', kind: 'composition', reviewedSha256: 'dbd5a78b0de015f6df4b0148f839d0edaae20fbe3f24e735075e5c3556733815' },
  { legacy: 'functions/functions_tools/ReactionTool.js', implementation: 'src/modules/qqTools/infrastructure/ReactionTool.ts', kind: 'composition', reviewedSha256: '93a877ebf8419b185e5d263680089ba9bcd72fc8df6014c45fb2961fe4f63ae9' },
  { legacy: 'functions/functions_tools/RecallTool.js', implementation: 'src/modules/qqTools/infrastructure/RecallTool.ts', kind: 'composition', reviewedSha256: 'eb969dc81aff61286ede9f11877cae4660a91b95d6cfb3c6fea54b95cda53a8b' },
  { legacy: 'functions/functions_tools/ChatHistoryTool.js', implementation: 'src/modules/qqTools/infrastructure/ChatHistoryTool.ts', kind: 'composition', reviewedSha256: '132d247c9e15e934da301aff47704fd1802bcc4d76c1ab31ca249b846c29d29c' },
  { legacy: 'functions/functions_tools/ReminderTool.js', implementation: 'src/modules/qqTools/infrastructure/ReminderTool.ts', kind: 'composition', reviewedSha256: '6024cf64e80299c169deb84d63fa79d16704f12cb1aac7894e4f347f7d3a60eb' },
  { legacy: 'domains/games/uma/UmaRaceManager.js', implementation: 'src/modules/games/infrastructure/uma/UmaRaceManager.ts', kind: 'composition', reviewedSha256: '7e3b624bfb9740a4f80d860ddd4a44fbd8277f9dc19d510b783c42ee76fcb10d' },
  { legacy: 'domains/games/deltaforce/DeltaForceClient.js', implementation: 'src/modules/games/infrastructure/DeltaForceClient.ts' },
  { legacy: 'domains/games/deltaforce/DeltaForceObjectCache.js', implementation: 'src/modules/games/infrastructure/DeltaForceObjectCache.ts', kind: 'composition', reviewedSha256: '9e9765d394c78565bd5fdec27233c2af5b5df1a20db30ed0e2e7fa3fd847225c' },
  { legacy: 'utils/deltaForceIntent.js', implementation: 'src/modules/games/domain/deltaForceIntent.ts', kind: 'composition', reviewedSha256: '2dd9cfdb0e1ebaeb83f2c5fd2685870a570fcbb48a27445681dc0776fbe45fe6' },
  { legacy: 'domains/games/deltaforce/DeltaForceReportRenderer.js', implementation: 'src/modules/games/infrastructure/DeltaForceReportRenderer.ts', kind: 'composition', reviewedSha256: '2b15107aa19392f1726b6ba2f26740c1d951659987b9ea3bdacd6a026f42f8d9' },
  { legacy: 'domains/games/deltaforce/model/DeltaForceReport.js', implementation: 'src/modules/games/infrastructure/DeltaForceReport.ts', kind: 'composition', reviewedSha256: 'fbbe188304d03bd24d3e84ff1cb8e27a2a8d75e505ec6c1a12da0924c567e9bd' },
  { legacy: 'domains/games/deltaforce/app.js', implementation: 'src/modules/games/infrastructure/deltaForceApp.ts', kind: 'composition', reviewedSha256: 'bee2528e3409f09671e0536005c972f3ee53b3a8d9a777349856eec2d35e658d' },
  { legacy: 'functions/functions_tools/DeltaForceTool.js', implementation: 'src/modules/games/infrastructure/DeltaForceTool.ts', kind: 'composition', reviewedSha256: '26a44b3728eead6cf3d01d4c268b4c02fdf02b76ee0607a649f24bcc02880209' },
  { legacy: 'domains/games/uma/app.js', implementation: 'src/modules/games/infrastructure/uma/app.ts', kind: 'composition', reviewedSha256: '629d4384d06ef4c5ec191a80e202b868e9007f2c319b9c9d15214bb0ee2f9749' },
  { legacy: 'domains/games/uma/UmaRaceReportRenderer.js', implementation: 'src/modules/games/infrastructure/uma/UmaRaceReportRenderer.ts', kind: 'composition', reviewedSha256: 'a2180516d2f6c62cb59e124fb64d6defaded5bd441c3b32c0de69b642b3d6203' },
  { legacy: 'domains/games/uma/model/UmaRaceReport.js', implementation: 'src/modules/games/infrastructure/uma/UmaRaceReport.ts', kind: 'composition', reviewedSha256: '73730ce3daa0d42d90e451419a881201bc9b505dac269253a425e21997edc59a' },
  { legacy: 'domains/dice/DiceRuleExpression.js', implementation: 'src/modules/dice/infrastructure/DiceRuleExpression.ts' },
  { legacy: 'domains/dice/DiceRuleSession.js', implementation: 'src/modules/dice/infrastructure/DiceRuleSession.ts' },
  { legacy: 'domains/dice/DiceRulePackManager.js', implementation: 'src/modules/dice/infrastructure/DiceRulePackManager.ts' },
  { legacy: 'domains/dice/app.js', implementation: 'src/modules/dice/infrastructure/app.ts', kind: 'composition', reviewedSha256: '80642df3f3c58fbe5cf6128740718363551ca7f6e271edc95ae0ed644d6c05d2' },
  { legacy: 'domains/dice/DeckManager.js', implementation: 'src/modules/dice/infrastructure/DeckManager.ts', kind: 'composition', reviewedSha256: '85889f174eedb433b2f916cea546f439de79e27eec6c4ea5bdc3a18f967f88d8' },
  { legacy: 'domains/dice/DiceManager.js', implementation: 'src/modules/dice/infrastructure/DiceManager.ts', kind: 'composition', reviewedSha256: 'cf18b4d5bb11a16676c00f6c558cfbce9a79964e96513c512567c2fd3190e214' },
  { legacy: 'domains/dice/SealExtRuntime.js', implementation: 'src/modules/dice/infrastructure/SealExtRuntime.ts', kind: 'composition', reviewedSha256: 'd53611986a3d456f0fb69c35a302c4b6c25d6493decd3d8d6e6ca53728be0271' },
  { legacy: 'domains/dice/logRecorder.js', implementation: 'src/modules/dice/infrastructure/logRecorder.ts', kind: 'composition', reviewedSha256: '31ac7c0b64e45e6e59715d22b339ab999ff0060064b6d930ed67785fa0cdc67e' },
  { legacy: 'domains/dice/diceCommandGateway.js', implementation: 'src/modules/dice/domain/diceCommandGateway.ts', kind: 'composition', reviewedSha256: 'fe44b3cc38665672496d18ecd3ce9d15473da57af186c166111cb0425c455d32' },
  { legacy: 'domains/dice/diceCommandPolicy.js', implementation: 'src/modules/dice/infrastructure/diceCommandPolicy.ts' },
  { legacy: 'domains/dice/diceReplyCatalog.js', implementation: 'src/modules/dice/domain/diceReplyCatalog.ts' },
  { legacy: 'domains/dice/sealCocDefaults.js', implementation: 'src/modules/dice/domain/sealCocDefaults.ts' },
  { legacy: 'domains/dice/sealSkillAliases.js', implementation: 'src/modules/dice/domain/sealSkillAliases.ts' },
  { legacy: 'domains/dice/DiceRuleSchema.js', implementation: 'src/modules/dice/infrastructure/DiceRuleSchema.ts' },
  { legacy: 'utils/diceRandom.js', implementation: 'src/modules/dice/infrastructure/diceRandom.ts' },
  { legacy: 'functions/functions_tools/BingImageSearchTool.js', implementation: 'src/modules/content/infrastructure/BingImageSearchTool.ts', kind: 'composition', reviewedSha256: 'e85261496ff30009e9663f84d46e14d80795fdf2b77ef48ac442376ec1660d71' },
  { legacy: 'functions/functions_tools/SendLocalEmojiTool.js', implementation: 'src/modules/content/infrastructure/SendLocalEmojiTool.ts', kind: 'composition', reviewedSha256: '1d5a7e8efcd15aaae74c70a00a3df9a2064e11a94c28bee20e7ea7d72dec1563' },
  { legacy: 'functions/functions_tools/EmojiSearchTool.js', implementation: 'src/modules/content/infrastructure/EmojiSearchTool.ts', kind: 'composition', reviewedSha256: 'dc7ab263f688edac91e5dc592647e9ec3f77a17a90f44c1d433e11d00cf69013' },
  { legacy: 'domains/emoji/emojiSelection.js', implementation: 'src/modules/emoji/infrastructure/emojiSelection.ts' },
  { legacy: 'domains/emoji/app.js', implementation: 'src/modules/emoji/infrastructure/app.ts', kind: 'composition', reviewedSha256: 'f5c1cc27bb587796cab1319d8d54bf1cb01b84f31c46f5203c786387e137a5d4' },
  { legacy: 'domains/emoji/EmojiPackManager.js', implementation: 'src/modules/emoji/infrastructure/EmojiPackManager.ts', kind: 'composition', reviewedSha256: '17f1821c355b180915949639d4bed37a3bbab7cff5c4de85d058597a3d40b980' },
  { legacy: 'functions/functions_tools/puppeteer/WebParser.js', implementation: 'src/modules/media/infrastructure/WebParser.ts', kind: 'composition', reviewedSha256: '4b2379eac10dd1f2e47d306dc74dfe35d68870d0002f5925c9e8f43e4d1f8ebb' },
  { legacy: 'functions/functions_tools/puppeteer/WebContentExtractor.js', implementation: 'src/modules/media/infrastructure/WebContentExtractor.ts', kind: 'composition', reviewedSha256: 'a6e521e63f629e61bb317c64ddf218d532c43cbda6ee05f81714e20c12b1c38e' },
  { legacy: 'functions/functions_tools/SearchInformationTool.js', implementation: 'src/modules/toolSupport/infrastructure/SearchInformationTool.ts', kind: 'composition', reviewedSha256: '5b99cd4fad9bc9cac99fdb6032fd579c3260924a5216da80ef5f312aba77d043' },
  { legacy: 'functions/functions_tools/webParserTool.js', implementation: 'src/modules/toolSupport/infrastructure/webParserTool.ts', kind: 'composition', reviewedSha256: '43790c220a2d8a57359d52596033d57c06049d82a98df58fd6f9a30196dcfe21' },
  { legacy: 'functions/functions_tools/WaitTool.js', implementation: 'src/modules/toolSupport/infrastructure/WaitTool.ts', kind: 'composition', reviewedSha256: 'ac3406f269a56739f222e233100589083226ab0fed1e7e05f36ff87016497b74' },
  { legacy: 'utils/redis-util.js', implementation: 'src/modules/shared/infrastructure/redisUtilities.ts', kind: 'composition', reviewedSha256: 'c049effcea18bcc74d0580087ad8e4f03876d36225c0e6334196c493713fd08b' },
  { legacy: 'utils/personaReplayCore.js', implementation: 'src/modules/conversation/domain/personaReplayCore.ts' },
  { legacy: 'model/base.js', implementation: 'src/modules/rendering/infrastructure/base.ts', kind: 'composition', reviewedSha256: '2e6fcabdaad621c68a1121349db91a65e392c8f715ee44af08eafa4d15c11233' },
  { legacy: 'functions/tools/preview.js', implementation: 'src/modules/rendering/infrastructure/preview.ts', kind: 'composition', reviewedSha256: '2be78a85a26eb05be81ab8897ce83b3bc26077b75acb2c47153be9d1b4cd26b3' },
  { legacy: 'functions/functions_tools/TextImageTool.js', implementation: 'src/modules/rendering/infrastructure/TextImageTool.ts', kind: 'composition', reviewedSha256: 'a275638636c01e93a68bf5447b1f7504133184c9c76059948c27d7321ffe6274' },
  { legacy: 'domains/media/bilibili/app.js', implementation: 'src/modules/media/infrastructure/BilibiliRelayPlugin.ts', kind: 'composition', reviewedSha256: '83265cca688771c997fc0d4fde55dddc144dfb6a0dfee802c8640e511460cb75' },
  { legacy: 'domains/media/magnetsearch/app.js', implementation: 'src/modules/media/infrastructure/MagnetSearchPlugin.ts', kind: 'composition', reviewedSha256: 'ae683067c79c7c2aadd4f71e4648834d2481e667591da3504b46da50ff9375d5' },
  { legacy: 'domains/media/magnetsearch/model/MagnetSearchReport.js', implementation: 'src/modules/media/infrastructure/MagnetSearchReport.ts', kind: 'composition', reviewedSha256: '24f7fa3f0d6340ed7dcbff819f32cd05020d14afd8be80a6dcfe8d678633cf2e' },
  { legacy: 'domains/media/magnetsearch/MagnetSearchReportRenderer.js', implementation: 'src/modules/media/infrastructure/MagnetSearchReportRenderer.ts', kind: 'composition', reviewedSha256: '49ffba9d6db02e9c47c96740e5b829ddc6d71e0be8f99b1f23a0da4fa9ec28f5' },
  { legacy: 'domains/media/magnetsearch/MagnetSearchClient.js', implementation: 'src/modules/media/infrastructure/MagnetSearchClient.ts' },
  { legacy: 'functions/functions_tools/ModrinthTool.js', implementation: 'src/modules/toolSupport/infrastructure/ModrinthTool.ts' },
  { legacy: 'model/ModrinthCard.js', implementation: 'src/modules/media/infrastructure/ModrinthCard.ts', kind: 'composition', reviewedSha256: 'fb0b2ae5662d45668973c5e12cc33ece8d79a90d961956e554b83390069eeace' },
  { legacy: 'utils/ModrinthCardRenderer.js', implementation: 'src/modules/media/infrastructure/ModrinthCardRenderer.ts', kind: 'composition', reviewedSha256: 'f9e0ccf0df47a7137e2aa3eb70916db2684b76b934aad295a7e21abd1fd1c979' },
  { legacy: 'utils/modrinth.js', implementation: 'src/modules/media/infrastructure/modrinth.ts' },
  { legacy: 'functions/functions_tools/AiMindMapTool.js', implementation: 'src/modules/content/infrastructure/AiMindMapTool.ts', kind: 'composition', reviewedSha256: '72beb266a369179b43a2ac0eccd8f6466ce8893ed57b9d9df56d16f8b901198a' },
  { legacy: 'functions/functions_tools/ExcelWorkbookTool.js', implementation: 'src/modules/content/infrastructure/ExcelWorkbookTool.ts', kind: 'composition', reviewedSha256: '1ddcdf81156c4713d2c6df4ceeb564920984a2e2709a5d1267230e87d82732b2' },
  { legacy: 'utils/excelWorkbook.js', implementation: 'src/modules/content/infrastructure/excelWorkbook.ts' },
  { legacy: 'utils/excelRequestPolicy.js', implementation: 'src/modules/content/infrastructure/excelRequestPolicy.ts' },
  { legacy: 'utils/excelFileContext.js', implementation: 'src/modules/content/infrastructure/excelFileContext.ts' },
  { legacy: 'functions/functions_tools/GithubTool.js', implementation: 'src/modules/knowledge/infrastructure/GithubTool.ts', kind: 'composition', reviewedSha256: 'a54f4cc956138f897ca8b895bf3e1aa0f3c2df79eadae3a8bf8bd9109015748e' },
  { legacy: 'functions/functions_tools/ForgetGroupKnowledgeTool.js', implementation: 'src/modules/knowledge/infrastructure/ForgetGroupKnowledgeTool.ts' },
  { legacy: 'utils/groupKnowledgeForgetPolicy.js', implementation: 'src/modules/knowledge/domain/groupKnowledgeForgetPolicy.ts' },
  { legacy: 'domains/knowledge/app.js', implementation: 'src/modules/knowledge/infrastructure/knowledgePlugin.ts', kind: 'composition', reviewedSha256: '148b7c64e95781c562433fad01adef5a158d3fc2775a88221fa47c0a52162b94' },
  { legacy: 'domains/knowledge/KnowledgeExpander.js', implementation: 'src/modules/knowledge/infrastructure/KnowledgeExpander.ts' },
  { legacy: 'domains/knowledge/KnowledgeSearcher.js', implementation: 'src/modules/knowledge/infrastructure/KnowledgeSearcher.ts' },
  { legacy: 'functions/functions_tools/TorrentDownloadTool.js', implementation: 'src/modules/media/infrastructure/TorrentDownloadTool.ts', kind: 'composition', reviewedSha256: '2b003a4fce0fa845ae442819cd0f16205304d4a354fd377f6369c9a317bcab2e' },
  { legacy: 'utils/torrentListCard.js', implementation: 'src/modules/media/infrastructure/torrentListCard.ts', kind: 'composition', reviewedSha256: '25ced9286234ac0dc2e2a0dc96a117ee12437b2eaa2c7f1570b451c6a81a58ec' },
  { legacy: 'utils/torrentDownload.js', implementation: 'src/modules/media/infrastructure/torrentDownload.ts' },
  { legacy: 'utils/douyinMessage.js', implementation: 'src/modules/media/infrastructure/douyinMessage.ts', kind: 'composition', reviewedSha256: '8b69ae250e8b1ddbb223cb5107aa3777013537e202876510e34d7809b85b4ce5' },
  { legacy: 'utils/douyinMediaRelay.js', implementation: 'src/modules/media/infrastructure/douyinMediaRelay.ts', kind: 'composition', reviewedSha256: 'b257955a20050a63ba4095bb0dbe19330f7de2e702dfea57651405c552d45fce' },
  { legacy: 'utils/douyinBrowserResolver.js', implementation: 'src/modules/media/infrastructure/douyinBrowserResolver.ts', kind: 'composition', reviewedSha256: '3cf19069e22189915fba00faa13936b4e586d17b5112d0f384dd342ac4292702' },
  { legacy: 'functions/functions_tools/VideoAnalysisTool.js', implementation: 'src/modules/toolSupport/infrastructure/VideoAnalysisTool.ts', kind: 'composition', reviewedSha256: '0f824c68f15c7d73155ca17fe8250ec53e3d1c6c72b34b612b7805d5ed445c67' },
  { legacy: 'functions/functions_tools/SearchVideoTool.js', implementation: 'src/modules/toolSupport/infrastructure/SearchVideoTool.ts', kind: 'composition', reviewedSha256: '4a9903619d60d0b4c3aa76cb6a0d5be6e7890fbbae8c221038088c4124ffbab1' },
  { legacy: 'functions/functions_tools/PixivDownloadTool.js', implementation: 'src/modules/toolSupport/infrastructure/PixivDownloadTool.ts', kind: 'composition', reviewedSha256: '39a00f30aa47fa8268709587c3885ad2e007d1a3af67dccb8471920cf5982a37' },
  { legacy: 'functions/functions_tools/PixivSearchTool.js', implementation: 'src/modules/toolSupport/infrastructure/PixivSearchTool.ts', kind: 'composition', reviewedSha256: '6d5122009f05dbf2189dc57ba6aff38b57eefe39ac1bf8b82012ea14f7ec8e32' },
  { legacy: 'utils/pixivSearch.js', implementation: 'src/modules/media/infrastructure/pixivSearch.ts', kind: 'composition', reviewedSha256: '9c756ccdeed7c12e2417fe0128160ad1becf6aba8facd0e83bc74364729edba7' },
  { legacy: 'utils/pixivMediaRelay.js', implementation: 'src/modules/media/infrastructure/pixivMediaRelay.ts', kind: 'composition', reviewedSha256: 'f655c5e37e74e125f4f3b8cbbdf073ab1c4f88f5ed8dc855fd857d6fb7c62c5b' },
  { legacy: 'utils/pixivMessage.js', implementation: 'src/modules/media/infrastructure/pixivMessage.ts' },
  { legacy: 'utils/pixivIntent.js', implementation: 'src/modules/media/domain/pixivIntent.ts' },
  { legacy: 'functions/tools/sendvideos.js', implementation: 'src/modules/media/infrastructure/sendvideos.ts', kind: 'composition', reviewedSha256: '9850d35669e6b3d418679bf54adca07cfa5f56cc5d07a1359e04e49688f95151' },
  { legacy: 'functions/tools/bilibilivideoanalysis.js', implementation: 'src/modules/media/infrastructure/bilibilivideoanalysis.ts', kind: 'composition', reviewedSha256: '9e9947f2c3c13822bca28ce3676f976d299ddf21db5a9347bb4ce04f1fd689a7' },
  { legacy: 'functions/tools/BilibiliVideoSummary.js', implementation: 'src/modules/media/infrastructure/BilibiliVideoSummary.ts', kind: 'composition', reviewedSha256: '99874de17c1366013c3484333113ebbf47755021ea64696c76fa69c427296622' },
  { legacy: 'utils/youtubeMediaRelay.js', implementation: 'src/modules/media/infrastructure/youtubeMediaRelay.ts', kind: 'composition', reviewedSha256: '23fc68db9c583e312e2435655bc2f0553c57310cc6cc166a238397c9b91956da' },
  { legacy: 'utils/bilibiliMediaRelay.js', implementation: 'src/modules/media/infrastructure/bilibiliMediaRelay.ts', kind: 'composition', reviewedSha256: '15a1bb70dc8274241cd2eb3555ace5964cb9f3a3e2a9f19a325cb89b8a926ebe' },
  { legacy: 'utils/BilibiliAuthManager.js', implementation: 'src/modules/media/infrastructure/BilibiliAuthManager.ts', kind: 'composition', reviewedSha256: 'fd9a8c63497e3168d39d6489cc5667687a5d6eec71ad97fab680bceadc88cad3' },
  { legacy: 'utils/bilibiliMessage.js', implementation: 'src/modules/media/infrastructure/bilibiliMessage.ts' },
  { legacy: 'utils/youtubeMessage.js', implementation: 'src/modules/media/infrastructure/youtubeMessage.ts' },
  { legacy: 'utils/youtubeAuth.js', implementation: 'src/modules/media/infrastructure/youtubeAuth.ts' },
  { legacy: 'functions/functions_tools/SearchMusicTool.js', implementation: 'src/modules/media/infrastructure/SearchMusicTool.ts', kind: 'composition', reviewedSha256: 'a36a4a545196b0612d35e4b4cada0df78a2b513a8b937d8d64400cc222b9e121' },
  { legacy: 'functions/functions_tools/VoiceTool.js', implementation: 'src/modules/media/infrastructure/VoiceTool.ts', kind: 'composition', reviewedSha256: 'd0038e14dfa8dc2a7c0a27b2a2e401459394234abe0ec11984565c35c619aa11' },
  { legacy: 'utils/VolcengineVoiceProvider.js', implementation: 'src/modules/media/infrastructure/VolcengineVoiceProvider.ts' },
  { legacy: 'utils/musicShareRelay.js', implementation: 'src/modules/media/infrastructure/musicShareRelay.ts' },
  { legacy: 'functions/functions_tools/GoogleImageEditTool.js', implementation: 'src/modules/toolSupport/infrastructure/GoogleImageEditTool.ts', kind: 'composition', reviewedSha256: '07ae44dd92ef3e8309369ea40b9713c58e9cfccb3e6b65802dd0b002f268208a' },
  { legacy: 'functions/functions_tools/GoogleAnalysisTool.js', implementation: 'src/modules/toolSupport/infrastructure/GoogleAnalysisTool.ts', kind: 'composition', reviewedSha256: '25e38316672f5567dc704c30cc536f78e79cc470e4c076c41353cc027e8e737c' },
  { legacy: 'functions/functions_tools/BananaTool.js', implementation: 'src/modules/toolSupport/infrastructure/BananaTool.ts', additionalImplementations: ['src/modules/toolSupport/infrastructure/bananaAdapters.ts', 'src/modules/toolSupport/infrastructure/bananaDecoders.ts'], kind: 'composition', reviewedSha256: '510796504029cd9f89c1d1c086692c8ba7c88658d6bf68501ba682f3cbaf7756' },
  { legacy: 'utils/fileUtils.js', implementation: 'src/modules/shared/infrastructure/fileUtils.ts', kind: 'composition', reviewedSha256: '2dd7967a736cb46146f4b0ebe3628855b0e64f09192b3cd0dc997a7134d812d0' },
  { legacy: 'utils/longTaskFeedbackPolicy.js', implementation: 'src/modules/conversation/application/longTaskFeedbackPolicy.ts', kind: 'composition', reviewedSha256: 'b0e4f0c31f490a635068e4836ec8292b695e912533445e20ed3a4cb8fd128649' },
  { legacy: 'utils/mediaTypePolicy.js', implementation: 'src/modules/image/infrastructure/mediaTypePolicy.ts' },
  { legacy: 'utils/reliableImageSender.js', implementation: 'src/modules/image/infrastructure/reliableImageSender.ts', kind: 'composition', reviewedSha256: 'ad57170c56193e7c6862016064c347387b14ee56d53420d61de5a2ebf2376d25' },
  { legacy: 'functions/ask-ban.js', implementation: 'src/modules/toolSupport/domain/pluginCommand.ts' },
  { legacy: 'functions/tools/CalculateToken.js', implementation: 'src/modules/toolSupport/infrastructure/CalculateToken.ts' },
  { legacy: 'functions/tools/messageGenerator.js', implementation: 'src/modules/toolSupport/infrastructure/messageGenerator.ts' },
  { legacy: 'functions/tools/SearchClient.js', implementation: 'src/modules/toolSupport/infrastructure/SearchClient.ts' },
  { legacy: 'functions/tools/textract.js', implementation: 'src/modules/toolSupport/infrastructure/fileExtraction.ts', kind: 'composition', reviewedSha256: '68763d9ca0151714d19f25ee072c0485434d0d3fa91580fda84b0912e96b0e88' },
  { legacy: 'functions/other_tools/file.js', implementation: 'src/modules/toolSupport/infrastructure/fileExtraction.ts', kind: 'composition', reviewedSha256: '7a3f46eca3e8d433375ce32a6932543fbfb7c64ef3947b076a2b92b037fae45a' },
  { legacy: 'functions/tools/UploadFile.js', implementation: 'src/modules/toolSupport/infrastructure/UploadFile.ts', kind: 'composition', reviewedSha256: '0d29dfb6ae591f8e094341224b34b718aa106e75f81b6a54730438b6fbf9fc0a' },
  { legacy: 'functions/tools/processUploadedFile.js', implementation: 'src/modules/toolSupport/infrastructure/processUploadedFile.ts', kind: 'composition', reviewedSha256: '20cb5da86bdc556bdfee0887ec48aef91db3b532284e2c55ab69b3f075388cd1' },
  { legacy: 'functions/functions_tools/AbstractTool.js', implementation: 'src/modules/toolSupport/infrastructure/AbstractTool.ts' },
  { legacy: 'utils/botFederation.js', implementation: 'src/modules/platform/domain/botFederation.ts', kind: 'composition', reviewedSha256: '6939852d385731d7e8826572a40e5464df74b4312ef828622b46e5708038d614' },
  { legacy: 'utils/qqFaceTable.js', implementation: 'src/modules/platform/domain/qqFaceTable.ts' },
  { legacy: 'utils/redBagUtils.js', implementation: 'src/modules/platform/domain/redBagUtils.ts' },
  { legacy: 'utils/QQApi.js', implementation: 'src/modules/platform/infrastructure/QQApi.ts', kind: 'composition', reviewedSha256: '2a57edddf5d40ba5d6f65631d931764f4ba15d30b263a5926fba5a9ae861e0fc' },
  { legacy: 'utils/commandGate.js', implementation: 'src/modules/platform/infrastructure/commandGate.ts', kind: 'composition', reviewedSha256: '9ea6a7659a8cab5d6412676da8df4cd94de87cdf1dc7816e5eba1d26900531d2' },
  { legacy: 'utils/commandRegistry.js', implementation: 'src/modules/platform/infrastructure/commandRegistry.ts' },
  { legacy: 'utils/groupNames.js', implementation: 'src/modules/platform/infrastructure/groupNames.ts', kind: 'composition', reviewedSha256: '3cf41969d376e5cf1de2250d4f020ed0918c0047ec97c7476ef2ac5cfa4f3bf6' },
  { legacy: 'utils/qqVoiceAudio.js', implementation: 'src/modules/platform/infrastructure/qqVoiceAudio.ts' },
  { legacy: 'utils/request.js', implementation: 'src/modules/shared/infrastructure/request.ts', kind: 'composition', reviewedSha256: 'fe8c60259868058ac450882910a896371f00022e5f756d124e520be13267b0e2' },
  { legacy: 'utils/sharedBrowser.js', implementation: 'src/modules/shared/infrastructure/sharedBrowser.ts', kind: 'composition', reviewedSha256: 'dbe9a72e0bf2b8a5bff6e87ffeba53243f90a3611ccee62c5bc8d5729f51e853' },
  { legacy: 'utils/parallelDownload.js', implementation: 'src/modules/shared/infrastructure/parallelDownload.ts', kind: 'composition', reviewedSha256: '5c0e2fb23dd5fc9796f8ef175b5f2558a1201f5290bcd560cf749f42c916cba3' },
  { legacy: 'utils/common.js', implementation: 'src/modules/foundation/domain/common.ts' },
  { legacy: 'utils/singleFlightResolver.js', implementation: 'src/modules/foundation/infrastructure/singleFlightResolver.ts' },
  { legacy: 'utils/fileLock.js', implementation: 'src/modules/foundation/infrastructure/fileLock.ts' },
  { legacy: 'utils/proxiedFetch.js', implementation: 'src/modules/foundation/infrastructure/proxiedFetch.ts' },
  { legacy: 'utils/textUtils.js', implementation: 'src/modules/foundation/domain/textUtils.ts' },
  { legacy: 'utils/LocalToolRegistry.js', implementation: 'src/modules/tools/infrastructure/LocalToolRegistry.ts', kind: 'composition', reviewedSha256: 'be74b601c21d424bd147edc67a083d62a265213eb56f04dce0a958e337198dfd' },
  { legacy: 'utils/toolSkills.js', implementation: 'src/modules/tools/domain/toolSkills.ts' },
  { legacy: 'utils/semanticToolPolicy.js', implementation: 'src/modules/tools/domain/semanticToolPolicy.ts' },
  { legacy: 'apps/lib/finalReply.js', implementation: 'src/modules/conversation/application/finalReply.ts', kind: 'composition', reviewedSha256: '6cc1927170a2646d1cd75694ac13902eea1a3b9dd0418d559d65d25a65fad3b8' },
  { legacy: 'apps/lib/memoryReplies.js', implementation: 'src/modules/conversation/application/memoryReplies.ts', kind: 'composition', reviewedSha256: 'c89a4ffe03b3dc109f01a3c3d33ab7be399a5854b020a4cfe5b16cc30a0a77bf' },
  { legacy: 'utils/messageContext.js', implementation: 'src/modules/conversation/domain/messageContext.ts' },
  { legacy: 'utils/actionOutcomes.js', implementation: 'src/modules/conversation/domain/actionOutcomes.ts' },
  { legacy: 'utils/promptLayers.js', implementation: 'src/modules/conversation/domain/promptLayers.ts' },
  { legacy: 'utils/turnPresentation.js', implementation: 'src/modules/conversation/domain/turnPresentation.ts' },
  { legacy: 'utils/turnPlan.js', implementation: 'src/modules/conversation/infrastructure/turnPlan.ts' },
  { legacy: 'utils/turnContinuity.js', implementation: 'src/modules/conversation/application/turnContinuity.ts' },
  { legacy: 'utils/turnTrace.js', implementation: 'src/modules/conversation/infrastructure/turnTrace.ts' },
  { legacy: 'utils/agentIntelligence.js', implementation: 'src/modules/conversation/domain/agentIntelligence.ts' },
  { legacy: 'utils/promptCompiler.js', implementation: 'src/modules/conversation/domain/promptCompiler.ts' },
  { legacy: 'utils/systemPromptTemplate.js', implementation: 'src/modules/conversation/domain/systemPromptTemplate.ts' },
  { legacy: 'utils/promptLayerCache.js', implementation: 'src/modules/conversation/application/promptLayerCache.ts' },
  { legacy: 'utils/solutionExplanationStyle.js', implementation: 'src/modules/conversation/domain/solutionExplanationStyle.ts' },
  { legacy: 'utils/avatarReferencePolicy.js', implementation: 'src/modules/conversation/domain/avatarReferencePolicy.ts' },
  { legacy: 'utils/understandingBrief.js', implementation: 'src/modules/conversation/infrastructure/understandingBrief.ts' },
  { legacy: 'utils/turnPromptComposer.js', implementation: 'src/modules/conversation/infrastructure/turnPromptComposer.ts', kind: 'composition', reviewedSha256: 'ba10fb1124595312ca4a605ea0eb8c1943a2641ff00da750fa8beeed2c277f54' },
  { legacy: 'utils/turnDiagnostics.js', implementation: 'src/modules/conversation/domain/turnDiagnostics.ts', kind: 'composition', reviewedSha256: '97387298728a5fec86f0eda520be47f4d28e298e1361f37e90d43c52bebf172d' },
  { legacy: 'utils/intentFastPath.js', implementation: 'src/modules/conversation/domain/intentFastPath.ts' },
  { legacy: 'utils/replyExecutionRoute.js', implementation: 'src/modules/conversation/domain/replyExecutionRoute.ts' },
  { legacy: 'utils/mentionRoleRouting.js', implementation: 'src/modules/conversation/domain/mentionRoleRouting.ts' },
  { legacy: 'utils/drawFailureNote.js', implementation: 'src/modules/conversation/domain/drawFailureNote.ts' },
  { legacy: 'utils/addresseeSignals.js', implementation: 'src/modules/conversation/domain/addresseeSignals.ts' },
  { legacy: 'utils/internalStatusLeak.js', implementation: 'src/modules/conversation/domain/internalStatusLeak.ts' },
  { legacy: 'utils/groupContextState.js', implementation: 'src/modules/conversation/application/groupContextState.ts' },
  { legacy: 'utils/recentImageContinuation.js', implementation: 'src/modules/conversation/application/recentImageContinuation.ts', kind: 'composition', reviewedSha256: 'c48d0d170a50d80b3d7e804555729ecc8ab51535b489d541567554de319df51f' },
  { legacy: 'utils/chatTurnDurability.js', implementation: 'src/modules/conversation/application/chatTurnDurability.ts', additionalImplementations: ['src/adapters/qqIdentity.ts'], kind: 'composition', reviewedSha256: 'f6068ed1e42086bf430b38d38b7d27baa31ee1f87483cc3afc4284774f9af4f8' },
  { legacy: 'utils/redisClient.js', implementation: 'src/modules/conversation/infrastructure/redisFileRepository.ts', kind: 'composition', reviewedSha256: '31007cbe62e649e2eadb8cd3c9e53935b18f74e49e340924c987fc2c12eca965' },
  { legacy: 'utils/mentionTargets.js', implementation: 'src/modules/conversation/domain/mentionTargets.ts', kind: 'composition', reviewedSha256: 'a2e5c3dad9bd68730a4c58f2a6c166122cf1c5b0dd9c964c7987929a2747b912' },
  { legacy: 'apps/lib/teachingFacts.js', implementation: 'src/modules/conversation/domain/teachingFacts.ts' },
  { legacy: 'apps/lib/avatarReference.js', implementation: 'src/modules/conversation/infrastructure/avatarReference.ts', kind: 'composition', reviewedSha256: '3bad179184db16b656d59301a102287c876b6bc516757ab15246f32c1cdbed71' },
  { legacy: 'apps/lib/promptContext.js', implementation: 'src/modules/conversation/infrastructure/promptContext.ts', kind: 'composition', reviewedSha256: '1988b7762e0ee8737361ecc364b20c907f427f307ae8977bbc887eaffe45d431' },
  { legacy: 'apps/lib/taskStatus.js', implementation: 'src/modules/conversation/infrastructure/taskStatus.ts', kind: 'composition', reviewedSha256: '4c7341b7b16a6389588d15febf5c700fbb67c8937a766772315e6c04a8f77667' },
  { legacy: 'core/intent/messageIntent.js', implementation: 'src/modules/conversation/domain/messageIntent.ts', kind: 'composition', reviewedSha256: '24ebb16007987a6767471a95dc9bdad62173550ffdcebe118444096142f57330' },
  { legacy: 'apps/lib/chatTurn.js', implementation: 'src/modules/tools/infrastructure/chatTurn.ts', additionalImplementations: ['src/modules/tools/infrastructure/groupNameCache.ts'], kind: 'composition', reviewedSha256: 'fc95f9c07abd0f04b32ccbf6e0338385d20619801346d138e5f74f317bdf4427' },
  { legacy: 'utils/personaSource.js', implementation: 'src/modules/conversation/domain/personaSource.ts' },
  { legacy: 'utils/personaTonePolicy.js', implementation: 'src/modules/conversation/domain/personaTonePolicy.ts' },
  { legacy: 'utils/personaMoods.js', implementation: 'src/modules/conversation/domain/personaMoods.ts' },
  { legacy: 'utils/replyRhythm.js', implementation: 'src/modules/conversation/domain/replyRhythm.ts' },
  { legacy: 'utils/sendPacing.js', implementation: 'src/modules/conversation/domain/sendPacing.ts' },
  { legacy: 'utils/narrativeReply.js', implementation: 'src/modules/conversation/domain/narrativeReply.ts' },
  { legacy: 'utils/agentReplyComposer.js', implementation: 'src/modules/conversation/domain/agentReplyComposer.ts' },
  { legacy: 'utils/progressReplyBudget.js', implementation: 'src/modules/conversation/domain/progressReplyBudget.ts' },
  { legacy: 'utils/mentionFailureReply.js', implementation: 'src/modules/conversation/domain/mentionFailureReply.ts' },
  { legacy: 'utils/qqCodeFenceText.js', implementation: 'src/modules/conversation/domain/qqCodeFenceText.ts' },
  { legacy: 'utils/replySanitizer.js', implementation: 'src/modules/conversation/domain/replySanitizer.ts' },
  { legacy: 'utils/forbiddenWordGuard.js', implementation: 'src/modules/conversation/domain/forbiddenWordGuard.ts', kind: 'composition', reviewedSha256: '088bd2638145eecf101e4d3717f61129cba58c2409d3885df5e90decf6c06283' },
  { legacy: 'utils/emojiToolPolicy.js', implementation: 'src/modules/conversation/domain/emojiToolPolicy.ts' },
  { legacy: 'utils/editReferencePipeline.js', implementation: 'src/modules/conversation/domain/editReferencePipeline.ts' },
  { legacy: 'utils/outputGuardPipeline.js', implementation: 'src/modules/conversation/application/outputGuardPipeline.ts', kind: 'composition', reviewedSha256: '729fd1cd9d7a42eb15485ed0a11088ded3ab4e39adb054c0c478cbd81e7725f5' },
  { legacy: 'utils/chatFailureReply.js', implementation: 'src/modules/conversation/application/chatFailureReply.ts', kind: 'composition', reviewedSha256: '51be99e12f4291fcf58733b0eb8cd45c388e12dac06fdde1c16393be536c12ff' },
  { legacy: 'utils/contextualProgressReply.js', implementation: 'src/modules/conversation/application/contextualProgressReply.ts', kind: 'composition', reviewedSha256: '2af2f961c1a453eb56aa923151a3ad7ad8b69ed9a167000080ed7f4296c5ac30' },
  { legacy: 'utils/thinkingForward.js', implementation: 'src/modules/conversation/application/thinkingForward.ts', kind: 'composition', reviewedSha256: 'bdb83af0ef6718270341c824e072b7c2bf22ece2033fa6d24a6340c176642d2a' },
  { legacy: 'utils/routeDecision.js', implementation: 'src/modules/conversation/application/routeDecision.ts', kind: 'composition', reviewedSha256: 'b2f393fdad6ca2dd02c662224a8fe80b0b22bdcfe900382524a9a05c3086958a' },
  { legacy: 'utils/SmartReply.js', implementation: 'src/modules/conversation/application/smartReply.ts', kind: 'composition', reviewedSha256: 'fdfeaeb54c268cc1cd122acb9f48ed37bf35752ca0fab61bd7733023605d9f83' },
  { legacy: 'utils/personaLibrary.js', implementation: 'src/modules/conversation/infrastructure/personaLibrary.ts', kind: 'composition', reviewedSha256: 'f9226199cac996362cbc18faca8b8cdfd65b8b4903ab8ab3068391051eb5f057' },
  { legacy: 'core/intent/modelIntentClassifier.js', implementation: 'src/modules/conversation/application/modelIntentClassifier.ts' },
  { legacy: 'apps/lib/messageSegments.js', implementation: 'src/modules/conversation/domain/messageSegments.ts' },
  { legacy: 'apps/lib/textPolicy.js', implementation: 'src/modules/conversation/domain/textPolicy.ts' },
  { legacy: 'apps/lib/replyRendering.js', implementation: 'src/modules/conversation/application/replyRendering.ts', kind: 'composition', reviewedSha256: 'c09ac5dcc052c2dfc3ebf957f682a2e8d1da5edfbc89299bd932c2c25e2e162f' },
  { legacy: 'apps/lib/messageFormatting.js', implementation: 'src/modules/conversation/application/messageFormatting.ts', kind: 'composition', reviewedSha256: 'cdf77c779e47dc9bfb234cbf5d0d64c189b94586935d05460d1705f32a076e90' },
  { legacy: 'apps/lib/conversationUtils.js', implementation: 'src/modules/conversation/infrastructure/conversationUtils.ts', kind: 'composition', reviewedSha256: '87835d8ba43bd4f0455dc327ad4b408debd08eb8090a9f9132fea50272124b6c' },
  { legacy: 'apps/lib/privateChat.js', implementation: 'src/modules/conversation/domain/privateChat.ts' },
  { legacy: 'apps/lib/smartDynamics.js', implementation: 'src/modules/conversation/domain/smartDynamics.ts', kind: 'composition', reviewedSha256: 'bd87b8b8b203e84d14d47bc2b3d72479646498bdb0ece07c41d4f967c9b3d6c6' },
  { legacy: 'apps/lib/splitState.js', implementation: 'src/modules/conversation/domain/splitState.ts' },
  { legacy: 'apps/lib/strictConversation.js', implementation: 'src/modules/conversation/infrastructure/strictConversation.ts', kind: 'composition', reviewedSha256: 'fdc0334256b34ea24165b377eaacb0032b86e618841d5ca946160c8fd03fd74a' },
  { legacy: 'apps/lib/smartConversation.js', implementation: 'src/modules/conversation/application/smartConversation.ts', kind: 'composition', reviewedSha256: '55f1bf6c5fbb16fccd491b7f43de68e2fec14f03e8618b3bb01ad3048b63419f' },
  { legacy: 'apps/lib/timingGate.js', implementation: 'src/modules/conversation/infrastructure/timingGate.ts', kind: 'composition', reviewedSha256: '0f8e825476d3cb93e265d38814f8884ab5c2032502f7ee54d0a698071ab5e867' },
  { legacy: 'utils/aiConversationGate.js', implementation: 'src/modules/conversation/domain/aiConversationGate.ts' },
  { legacy: 'utils/proactiveReplyFreshness.js', implementation: 'src/modules/conversation/domain/proactiveReplyFreshness.ts' },
  { legacy: 'utils/groupContextResolver.js', implementation: 'src/modules/conversation/infrastructure/groupContextResolver.ts' },
  { legacy: 'utils/smartLockPolicy.js', implementation: 'src/modules/conversation/domain/smartLockPolicy.ts', kind: 'composition', reviewedSha256: '2b054a0814d008b7cd8641909bf72180ec42158bf073f00038005d66c31a0351' },
  { legacy: 'utils/MCPClient.js', implementation: 'src/modules/tools/infrastructure/MCPClient.ts', kind: 'composition', reviewedSha256: '47271234ae7fd812a8e0b9255ec6e3df16d4a62cdeb4c046a19653a24d4bef33' },
  { legacy: 'apps/lib/semanticToolIntent.js', implementation: 'src/modules/tools/infrastructure/semanticToolIntent.ts', kind: 'composition', reviewedSha256: '719b93d592ae3a3899180fce8aabd305894823057b2377a1d1dab67a6e47270e' },
  { legacy: 'apps/lib/toolExecution.js', implementation: 'src/modules/tools/infrastructure/toolExecution.ts', kind: 'composition', reviewedSha256: 'e67c9836620649e0b59cdb56b4b0e6fc1e47d98d4fc7093d0ab8bfe96a081a02' },
  { legacy: 'utils/toolContinuationPolicy.js', implementation: 'src/modules/tools/domain/toolContinuationPolicy.ts' },
  { legacy: 'utils/toolResultGrounding.js', implementation: 'src/modules/tools/domain/toolResultGrounding.ts' },
  { legacy: 'utils/toolManifestRegistry.js', implementation: 'src/modules/tools/domain/toolManifestRegistry.ts', kind: 'composition', reviewedSha256: 'bbf3cf8078373e582d79658ffa8bf9b385bc41b37952063657f40a438df581c6' },
  { legacy: 'utils/builtinToolManifests.js', implementation: 'src/modules/tools/domain/builtinToolManifests.ts', kind: 'composition', reviewedSha256: 'e204c55373a423d701be42ec6ef2417ee6fe5c8b6b738040c6dacc357a038ff1' },
  { legacy: 'utils/toolIntentManifests.js', implementation: 'src/modules/tools/domain/toolIntentManifests.ts', kind: 'composition', reviewedSha256: '7c2bc36eaa485d30ca59ec62a28a9c7fadf3658a10e5382099db06bfe3e0b42e' },
  { legacy: 'domains/memory/commandsApp.js', implementation: 'src/modules/memory/infrastructure/memoryCommands.ts', kind: 'composition', reviewedSha256: 'ee890fbfbf7e2e5ab8bcc52dede2e79491b1c1a649e6b2d84f745b6594aa230d' },
  { legacy: 'domains/memory/EmotionManager.js', implementation: 'src/modules/memory/application/emotionManager.ts', kind: 'composition', reviewedSha256: 'dd1a8c0c9c86293d3010d11281ed032e0e8406c931d6fca93d90c4aaa8eb5521' },
  { legacy: 'domains/memory/ExpressionLearner.js', implementation: 'src/modules/memory/application/expressionLearner.ts', kind: 'composition', reviewedSha256: '9296fc96a477df36502d9d3745c01da682350f0166f851dc8bf6e69a4cf58a6b' },
  { legacy: 'domains/memory/PersonProfileInjector.js', implementation: 'src/modules/memory/application/personProfileInjector.ts', kind: 'composition', reviewedSha256: '797e4acbc3f1a60cb61b9f2d1964bed663530a059eb9a77b0d5eb9ad0c334199' },
  { legacy: 'domains/memory/PersonaFeedbackManager.js', implementation: 'src/modules/memory/infrastructure/personaFeedbackManager.ts', kind: 'composition', reviewedSha256: '4e9ec5e3fe4f99e390648fef46728ff8ef69b7a2fe63a4c81d1ee684b105aa01' },
  { legacy: 'domains/memory/MemoryManager.js', implementation: 'src/modules/memory/infrastructure/memoryManager.ts', kind: 'composition', reviewedSha256: '4580de7a258dff96ad98fc28803d02f9cf493a8d23c33b2c482bd853fe0f6c50' },
  { legacy: 'utils/expressionSequence.js', implementation: 'src/modules/memory/domain/expressionSequence.ts' },
  { legacy: 'domains/memory/engine/constants.js', implementation: 'src/modules/memory/infrastructure/engine/constants.ts' },
  { legacy: 'domains/memory/engine/boundary.js', implementation: 'src/modules/memory/infrastructure/engine/boundary.ts' },
  { legacy: 'domains/memory/engine/conflictResolver.js', implementation: 'src/modules/memory/infrastructure/engine/conflictResolver.ts' },
  { legacy: 'domains/memory/engine/entityModel.js', implementation: 'src/modules/memory/infrastructure/engine/entityModel.ts' },
  { legacy: 'domains/memory/engine/aliasRegistry.js', implementation: 'src/modules/memory/infrastructure/engine/aliasRegistry.ts' },
  { legacy: 'domains/memory/engine/stats.js', implementation: 'src/modules/memory/infrastructure/engine/stats.ts' },
  { legacy: 'domains/memory/engine/mentionResolver.js', implementation: 'src/modules/memory/infrastructure/engine/mentionResolver.ts' },
  { legacy: 'domains/memory/engine/retriever.js', implementation: 'src/modules/memory/infrastructure/engine/retriever.ts' },
  { legacy: 'domains/memory/engine/groupKnowledge.js', implementation: 'src/modules/memory/infrastructure/engine/groupKnowledge.ts' },
  { legacy: 'domains/memory/engine/groupWorkflow.js', implementation: 'src/modules/memory/infrastructure/engine/groupWorkflow.ts' },
  { legacy: 'domains/memory/engine/embeddings.js', implementation: 'src/modules/memory/infrastructure/engine/embeddings.ts', kind: 'composition', reviewedSha256: '144503cd7b4ca4f661b96e4e1d099e1abc9b46ea1eb396cb988792987aba92da' },
  { legacy: 'domains/memory/engine/extractor.js', implementation: 'src/modules/memory/infrastructure/engine/extractor.ts', kind: 'composition', reviewedSha256: 'd5cc1a82669cb7162ee4064c000916447e999bb05771d9546b65d2165362ed8a' },
  { legacy: 'domains/memory/engine/reflector.js', implementation: 'src/modules/memory/infrastructure/engine/reflector.ts', kind: 'composition', reviewedSha256: 'fb8cc6a740012ad9ac09279492402b9abc98b81e9ce1fe4456a52b0f125ea596' },
  { legacy: 'domains/memory/engine/redisStore.js', implementation: 'src/modules/memory/infrastructure/engine/redisStore.ts', kind: 'composition', reviewedSha256: 'd63615c30b727d978c9e43edef605f7fa7559211383822f71115dc1cf05968ce' },
  { legacy: 'utils/semanticMemoryWebApp.js', implementation: 'src/modules/memory/infrastructure/semanticMemoryWebApp.ts', kind: 'composition', reviewedSha256: '2f8ff0d7d5339288da526cf9ed059a1a7544197919f1018bc55094d329e97597' },
  { legacy: 'apps/SemanticMemory.js', implementation: 'src/modules/memory/infrastructure/semanticMemoryCommands.ts', kind: 'composition', reviewedSha256: 'c4552872fb9def917a0a10aea5b64fa3bffb444e9f8d26542a0be182b5f73dec' },
  { legacy: 'domains/semanticMemory/EmbeddingGateway.js', implementation: 'src/modules/memory/infrastructure/EmbeddingGateway.ts', kind: 'composition', reviewedSha256: '676374c1351095779d4d0722135a4bfeaab9bee0cf3da0560f5c4db8216dac2f' },
  { legacy: 'domains/semanticMemory/RerankGateway.js', implementation: 'src/modules/memory/infrastructure/RerankGateway.ts', kind: 'composition', reviewedSha256: '2fe0e1e3bad1f97193d9ed4b53d2c24ad04bf6e32b7d8fe3a7d022e343a1017f' },
  { legacy: 'domains/semanticMemory/SemanticMemoryStore.js', implementation: 'src/modules/memory/infrastructure/SemanticMemoryStore.ts', kind: 'composition', reviewedSha256: 'da03a3b98c55802dbd9f31d10ec27b05117cb954f5136a230a32025f4b7e5784' },
  { legacy: 'domains/semanticMemory/SemanticMemoryIndexer.js', implementation: 'src/modules/memory/infrastructure/SemanticMemoryIndexer.ts', kind: 'composition', reviewedSha256: 'c004aa3c3ac0a59c5e1e3bc889a2d04580607a738920dca08dab9874d60fa5f8' },
  { legacy: 'domains/semanticMemory/SemanticMemoryRetriever.js', implementation: 'src/modules/memory/infrastructure/SemanticMemoryRetriever.ts', kind: 'composition', reviewedSha256: '1f671439f0c939f7fdf7a797f70f6da4236cfefc14b8156f6e44efd147e36705' },
  { legacy: 'domains/semanticMemory/runtime.js', implementation: 'src/modules/memory/infrastructure/semanticRuntime.ts', kind: 'composition', reviewedSha256: 'ffd3d6802b0b8d7c6a300a2dc2b3d099b80bd699786aa389664bf39751fbd724' },
  { legacy: 'domains/semanticMemory/retrievalEval.js', implementation: 'src/modules/memory/infrastructure/retrievalEval.ts' },
  { legacy: 'domains/midtermMemory/MidtermSummaryManager.js', implementation: 'src/modules/memory/infrastructure/MidtermSummaryManager.ts', kind: 'composition', reviewedSha256: 'c860dc681bb5cc62478473413661030051b6c0214e5f28c43e3ab40ddce772e4' },
  { legacy: 'utils/episodicMemory.js', implementation: 'src/modules/memory/infrastructure/episodicMemory.ts' },
  { legacy: 'utils/memorySelfCorrection.js', implementation: 'src/modules/memory/infrastructure/memorySelfCorrection.ts', kind: 'composition', reviewedSha256: '4947ee170bbe80c10d6adf545c1a7bd5c2b1aa57295304dd15d7f1648cfc5d7e' },
  { legacy: 'domains/memory/GlobalStyleLearnerManager.js', implementation: 'src/modules/memory/infrastructure/globalStyleLearner.ts', kind: 'composition', reviewedSha256: '22f8c9f9e186c7110e0c88401ed361a83bc94b03e8a9f607d257895c5c9dd878' },
  { legacy: 'utils/pluginExportLoader.js', implementation: 'src/modules/platform/domain/pluginExportLoader.ts' },
  { legacy: 'utils/forwardBatches.js', implementation: 'src/modules/messaging/domain/forwardBatches.ts' },
  { legacy: 'utils/turnSession.js', implementation: 'src/modules/runtime/domain/turnSession.ts' },
  // Reviewed composition only: capability injection belongs to adapters, business to application TS.
  // A changed shim must be reviewed and registered again; a matching filename is not sufficient.
  { legacy: 'core/runtime/groupRuntime.js', implementation: 'src/modules/runtime/application/groupRuntime.ts', adapter: 'src/adapters/legacyRuntime.ts', kind: 'composition', reviewedSha256: '3a2ca27b9dad2d15fa204c7a3052d6ff6575f29176343b026b5acc63e56a8ddd' },
  { legacy: 'core/runtime/sharedRuntime.js', implementation: 'src/modules/runtime/application/sharedRuntime.ts', adapter: 'src/adapters/sharedRuntime.ts', kind: 'composition', reviewedSha256: 'ffa53a34e2251ada3e5a589063054e27436bff3b4e06cf143bc7de396c174a0d' },
  { legacy: 'utils/imageSourcePolicy.js', implementation: 'src/modules/image/domain/imageSourcePolicy.ts' },
  { legacy: 'utils/imageResult.js', implementation: 'src/modules/image/domain/imageResult.ts' },
  { legacy: 'utils/multipartFormData.js', implementation: 'src/modules/image/infrastructure/multipartFormData.ts' },
  { legacy: 'utils/imageTaskPolicy.js', implementation: 'src/modules/image/domain/imageTaskPolicy.ts' },
  { legacy: 'utils/imageFailurePolicy.js', implementation: 'src/modules/image/domain/imageFailurePolicy.ts' },
  { legacy: 'utils/imageDimensions.js', implementation: 'src/modules/image/domain/imageDimensions.ts' },
  { legacy: 'utils/visibleFailure.js', implementation: 'src/modules/models/domain/visibleFailure.ts' },
  { legacy: 'utils/imageGenerationFallback.js', implementation: 'src/modules/image/domain/providerConfig.ts', additionalImplementations: ['src/modules/image/application/legacyImageGeneration.ts'] },
  { legacy: 'utils/chatCompletionUrl.js', implementation: 'src/modules/models/domain/chatCompletionUrl.ts' },
  { legacy: 'utils/sideLLM.js', implementation: 'src/adapters/sideLLM.ts' },
  { legacy: 'utils/imageAspectRatio.js', implementation: 'src/modules/image/domain/imageAspectRatio.ts' },
  { legacy: 'utils/unicodeText.js', implementation: 'src/modules/models/domain/unicodeText.ts' },
  { legacy: 'utils/modelGateway.js', implementation: 'src/modules/models/domain/modelGateway.ts', additionalImplementations: ['src/adapters/modelFetch.ts'] },
  { legacy: 'utils/chatRequestRecovery.js', implementation: 'src/modules/models/application/chatRequestRecovery.ts' },
  { legacy: 'utils/imageRequestGuard.js', implementation: 'src/modules/image/domain/imageRequestGuard.ts' },
  { legacy: 'utils/providers/ThinkingProcessor.js', implementation: 'src/modules/models/domain/thinkingProcessor.ts' },
  { legacy: 'utils/apiClient.js', implementation: 'src/modules/models/application/modelExecution.ts', kind: 'composition', reviewedSha256: 'bd6c67a0c7b6653c064278f65de06e564ea8589b34e06bb4b0bacb75edf77faf' },
  { legacy: 'utils/aiProviderProbe.js', implementation: 'src/modules/models/application/aiProviderProbe.ts', kind: 'composition', reviewedSha256: 'dd99187a0e58d1c758786d10edbbf90a931f97155fcb135d86f54f1feea5e397' },
  { legacy: 'utils/chatFailureDiagnosis.js', implementation: 'src/modules/models/application/chatFailureDiagnosis.ts', kind: 'composition', reviewedSha256: '8b0256e61189492d748e74c1d6d6d9bb9611dc13548b81b1a1fadcf8e3d5123b' },
  { legacy: 'utils/guobaAiProviderConfig.js', implementation: 'src/modules/config/domain/aiProviderConfig.ts' },
  { legacy: 'models/configSchemas/conversation.js', implementation: 'src/modules/config/domain/schemas/shared/conversation.ts' },
  { legacy: 'models/configSchemas/permission.js', implementation: 'src/modules/config/domain/schemas/shared/permission.ts' },
  { legacy: 'models/configSchemas/triggers.js', implementation: 'src/modules/config/domain/schemas/shared/triggers.ts' },
  { legacy: 'models/configSchemas/aiCore.js', implementation: 'src/modules/config/domain/schemas/shared/aiCore.ts' },
  { legacy: 'models/configSchemas/basic.js', implementation: 'src/modules/config/domain/schemas/shared/basic.ts' },
  { legacy: 'models/configSchemas/reasoning.js', implementation: 'src/modules/config/domain/schemas/shared/reasoning.ts' },
  { legacy: 'models/Guoba/schemas/tools.js', implementation: 'src/modules/config/domain/schemas/guoba/tools.ts' },
  { legacy: 'models/Guoba/schemas/magnetSearch.js', implementation: 'src/modules/config/domain/schemas/guoba/magnetSearch.ts' },
  { legacy: 'models/Guoba/schemas/emoji.js', implementation: 'src/modules/config/domain/schemas/guoba/emoji.ts' },
  { legacy: 'models/Guoba/schemas/messageArchive.js', implementation: 'src/modules/config/domain/schemas/guoba/messageArchive.ts' },
  { legacy: 'models/configSchemas/dice.js', implementation: 'src/modules/config/domain/schemas/shared/dice.ts' },
  { legacy: 'models/Guoba/schemas/deltaForce.js', implementation: 'src/modules/config/domain/schemas/guoba/deltaForce.ts' },
  { legacy: 'models/configSchemas/memory.js', implementation: 'src/modules/config/domain/schemas/shared/memory.ts' },
  { legacy: 'models/Guoba/schemas/umaRace.js', implementation: 'src/modules/config/domain/schemas/guoba/umaRace.ts' },
  { legacy: 'models/Guoba/schemas/aiCore.js', implementation: 'src/modules/config/domain/schemas/guoba/aiCore.ts' },
  { legacy: 'models/configSchemas/tracking.js', implementation: 'src/modules/config/domain/schemas/shared/tracking.ts' },
  { legacy: 'models/Guoba/schemas/emotion.js', implementation: 'src/modules/config/domain/schemas/guoba/emotion.ts' },
  { legacy: 'models/Guoba/schemas/expression.js', implementation: 'src/modules/config/domain/schemas/guoba/expression.ts' },
  { legacy: 'models/Guoba/schemas/knowledge.js', implementation: 'src/modules/config/domain/schemas/guoba/knowledge.ts' },
  { legacy: 'models/Guoba/schemas/voice.js', implementation: 'src/modules/config/domain/schemas/guoba/voice.ts' },
  { legacy: 'models/configSchemas/persona.js', implementation: 'src/modules/config/domain/schemas/shared/persona.ts' },
  { legacy: 'models/configSchemas/messagePipeline.js', implementation: 'src/modules/config/domain/schemas/shared/messagePipeline.ts' },
  { legacy: 'models/configSchemas/riskControl.js', implementation: 'src/modules/config/domain/schemas/shared/riskControl.ts' },
  { legacy: 'models/configSchemas/groupGuard.js', implementation: 'src/modules/config/domain/schemas/shared/groupGuard.ts' },
  { legacy: 'models/configSchemas/groupNotice.js', implementation: 'src/modules/config/domain/schemas/shared/groupNotice.ts' },
  { legacy: 'console/lib/schemaConfig.js', implementation: 'src/adapters/config/schemaConfig.ts' },
  { legacy: 'console/lib/providerCredentials.js', implementation: 'src/adapters/config/providerCredentials.ts' },
  { legacy: 'utils/configWriter.js', implementation: 'src/modules/config/infrastructure/configRepository.ts', kind: 'composition', reviewedSha256: '104062c5197f73ac8cdf75db39a9894307fd3b7783dd57dfe67d8e29b6ffa970' },
  { legacy: 'core/config/configStore.js', implementation: 'src/modules/config/infrastructure/configStore.ts', kind: 'composition', reviewedSha256: 'e3e67595b296087799850131e887b99ffdaba71e6202e667e42e82a72a240cb7' },
  { legacy: 'model/config.js', implementation: 'src/modules/config/infrastructure/namedConfig.ts', kind: 'composition', reviewedSha256: '6ae8da4cd1cc092020e711d4137010d6e88a775661fd2375b2cdcb34fe2bf582' },
  { legacy: 'utils/thinkingForwardSettings.js', implementation: 'src/modules/config/infrastructure/thinkingForwardSettings.ts', kind: 'composition', reviewedSha256: '95b7f4d0dcba636dd3aedb545d075d451f4be5d9ec0b62537255a81365955751' },
  { legacy: 'models/Guoba/schemas/index.js', implementation: 'src/modules/config/application/configPanel.ts', kind: 'composition', reviewedSha256: '168ec9d7107df1690c053a9383394ac6592e8f3d6fbf8ba16c161b47f183b273' },
  { legacy: 'models/Guoba/configInfo.js', implementation: 'src/modules/config/application/configPanel.ts', kind: 'composition', reviewedSha256: '615c0e6389ef6016d937aa3807b10c9c741b2b2497477a3905ad59e2e8d76a3f' },
  { legacy: 'utils/messageCacheTtl.js', implementation: 'src/modules/messaging/domain/messageCacheTtl.ts' },
  { legacy: 'utils/deliveryObservability.js', implementation: 'src/modules/messaging/domain/deliveryObservability.ts' },
  { legacy: 'utils/messagePipeline/leaseHeartbeat.js', implementation: 'src/modules/messaging/infrastructure/leaseHeartbeat.ts' },
  { legacy: 'utils/messagePipeline/keyedSerialQueue.js', implementation: 'src/modules/messaging/infrastructure/keyedSerialQueue.ts' },
  { legacy: 'utils/messagePipeline/outboundArbiter.js', implementation: 'src/modules/messaging/application/outboundArbiter.ts' },
  { legacy: 'utils/messagePipeline/videoThumbnail.js', implementation: 'src/modules/messaging/infrastructure/videoThumbnail.ts' },
  { legacy: 'utils/MessageManager.js', implementation: 'src/modules/messaging/application/recentMessages.ts', kind: 'composition', reviewedSha256: '595dbc7d8ae8b4978f205bd868278afadb5d2e1763a49331cbce20203e3106cd' },
  { legacy: 'utils/MessageArchiveManager.js', implementation: 'src/modules/messaging/infrastructure/messageArchive.ts', kind: 'composition', reviewedSha256: '9845549d27c773910460451818044f8963fae04e348ac1b0d724e8a3bf2d66e6' },
  { legacy: 'utils/messageStats.js', implementation: 'src/modules/messaging/application/messageStats.ts', kind: 'composition', reviewedSha256: 'f8c26f4c2984ed59d22c2f69302ea514fdcb4a8b6c49b792a1de192ee1f54bfd' },
  { legacy: 'utils/messagePipeline/mediaArtifactStore.js', implementation: 'src/modules/messaging/infrastructure/mediaArtifactStore.ts', kind: 'composition', reviewedSha256: 'bd551b351319fba8f9db0c415efae081b5964effed79f323604ccaecc497f428' },
  { legacy: 'utils/messagePipeline/mediaOutbox.js', implementation: 'src/modules/messaging/infrastructure/mediaOutbox.ts', kind: 'composition', reviewedSha256: 'd7f2c33371c8304e22475be5b4e9ff40ddc73133ee06baa044f145a1218e402f' },
  { legacy: 'utils/messagePipeline/runtime.js', implementation: 'src/adapters/pipelineForwardContext.ts', kind: 'composition', reviewedSha256: '1e7b0a744b15d4d35b591231fbb64c365af5976a8e805d4224348853f24eaa38' },
  { legacy: 'utils/messagePipeline/riskSignalMonitor.js', implementation: 'src/adapters/riskSignalMonitor.ts', kind: 'composition', reviewedSha256: '5dc9fda0dcabc2e111fb21fc183b1c7c9384611a62578894bf241463c16d090f' },
  { legacy: 'utils/messagePipeline/mediaRelayAdminReport.js', implementation: 'src/modules/messaging/infrastructure/mediaRelayAdminReport.ts', kind: 'composition', reviewedSha256: '205b325a338991e394481b03633d40a0f12a99c0d50598ed3f0c314cf0d92adc' },
  { legacy: 'utils/messagePipeline/outboundThrottle.js', implementation: 'src/modules/messaging/application/outboundThrottle.ts', kind: 'composition', reviewedSha256: '36a21b15edb0ce5ccc6ebb37cf1389b0603903609776ba77cb32e0c8c89b008e' },
  { legacy: 'utils/messagePipeline/redisJobStore.js', implementation: 'src/modules/messaging/infrastructure/redisJobStore.ts', kind: 'composition', reviewedSha256: '2f0644efb97fbac02357db64979da32e42045438986d41865bd237490e7d7c7d' },
  { legacy: 'utils/messagePipeline/eventEnvelope.js', implementation: 'src/modules/messaging/infrastructure/eventEnvelope.ts', kind: 'composition', reviewedSha256: '556c779f0817eb8e1f38fc0c582b8fd6d79dfc0f2baac3163a3572d7016a8463' },
  { legacy: 'utils/messagePipeline/messagePipeline.js', implementation: 'src/modules/messaging/infrastructure/messagePipeline.ts', kind: 'composition', reviewedSha256: '2428501243e4a458ba5ce10c7bb0808ac60b780b7721cf5842a2f22155784c9c' },
  { legacy: 'utils/messagePipeline/deliveryGateway.js', implementation: 'src/modules/messaging/infrastructure/deliveryGateway.ts', kind: 'composition', reviewedSha256: 'fb5d98a1631d1a1dee3728e8b26966ed19ac0cac0d3a71842770e72b7ce42c9b' },
  { legacy: 'console/lib/pipelineJobs.js', implementation: 'src/modules/messaging/application/pipelineJobs.ts' },
];
export const bootstrapEntries = [
  // Reviewed 17fef9a against 5acd1ee: only four fixed, sanitized legacy-memory
  // diagnostics were added. Artifact verification and main(argv) delegation stay
  // here; command validation and migration remain in src/bootstrap TypeScript.
  { legacy: 'scripts/start-agent.mjs', kind: 'composition', reason: 'Artifact-verified standalone Agent entry, committed configuration restart, and fixed sanitized startup diagnostics', reviewedSha256: 'e3268ecd7878d3e42e19305720a1de38d0470ba63514609420291ef75adc816d' },
  {
    "legacy": "guoba.support.js",
    "kind": "composition",
    "reason": "Guoba metadata and configuration assembly",
    "reviewedSha256": "5f088230a61b78d214964cd0b6e46d1abc7d521d91027300fddb2e932909eae3"
  },
  {
    "legacy": "index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "1fa1d4b347010dd48ed220fcbd557d55a2fa9176df60159dc421956082c2be66"
  },
  {
    "legacy": "standalone/bl-dice-plugin/apps/dice.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "e8069341db734abaf35a2609cd3b3b5c4facb1e8643c09711856189edc386a2a"
  },
  {
    "legacy": "standalone/bl-dice-plugin/apps/diceLog.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "aaec7a6f745f6988e34444d8e8940662b3e323c61c9a4146bea657e62bedb7f8"
  },
  {
    "legacy": "standalone/bl-dice-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "ff50670abda10d7056116ba9c8278ea54e0965b340c426c38d6bddb38b872314"
  },
  {
    "legacy": "standalone/bl-emoji-plugin/apps/EmojiPackImport.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "a45bfceaf115b16bd0272066608a524f5df382a1f3ed5c774d29dbb8720c8888"
  },
  {
    "legacy": "standalone/bl-emoji-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "21ba5e8f3c9f3e7cc0e059e18721182d5acfb55a37e1fd1a0feb46630d50dcdc"
  },
  {
    "legacy": "standalone/bl-games-plugin/apps/DeltaForcePlugin.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "0881d284b448298206447a7fb00e29bcfa45256da769e65c0f4b8173cbdb866a"
  },
  {
    "legacy": "standalone/bl-games-plugin/apps/UmaRacePlugin.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "04d29f04c09a0aff112ecdba1b36bcebe83fa2cd090fc844f5609a115e75724d"
  },
  {
    "legacy": "standalone/bl-games-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "6ec071126fbeb63c05d41da3a544962de549324994c870e05346be462e915fac"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/apps/GroupGuardDecrease.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "4c473ab717f4d395111175f483f7823583109ae2b36fba6afc1a98f02b563db5"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/apps/GroupGuardIncrease.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "269bc6ef0cb4eb002007d69353202bb7547d20f408ef5d0ed621cd69a02bf472"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/apps/GroupGuardMessage.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "d2dfa070f0ee035fa5f608a437b1004c46258eaa31d8774002f46ac7db899b41"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/apps/GroupModerationMessage.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "65114497ef8d8539243dfbcdb7086ac5324d87f0f126ef738e7c131502304f82"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/apps/GroupNoticeDecrease.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "2835db7e62ea30170ea2ada3ad280f6a6779b5116bd2c0fd729b095e180c5744"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/apps/GroupNoticeIncrease.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "960369fed1f1b42033bb0e2c77fb0ead60e5aa8dce1eb444184cf6087d42d047"
  },
  {
    "legacy": "standalone/bl-group-admin-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "2c9739cfbcb596b9db30576340bb3af7fa16ece756735868e45b4cd63da76648"
  },
  {
    "legacy": "standalone/bl-knowledge-plugin/apps/knowledge.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "ac3c5d320d87170011a4bedb1559851685fce04537bca2fd4f1da7c7444f2b37"
  },
  {
    "legacy": "standalone/bl-knowledge-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "952fe9acf7c945d18391344784c9728fe42e28971f439384764b0c0382146ba4"
  },
  {
    "legacy": "standalone/bl-media-plugin/apps/BilibiliRelay.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "3c4e668e172d8263f563edd924767d70ee72ca19d7cc0fc88d5e771e297c2ca3"
  },
  {
    "legacy": "standalone/bl-media-plugin/apps/MagnetSearchPlugin.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "3274deac9a94e51e82a6f704b3092a68d113153bec9ae68f1ed384747fee1158"
  },
  {
    "legacy": "standalone/bl-media-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "5e21b9692a9fac487024df47869b9f0ed566a9f1a0b60401d54162f937817fd7"
  },
  {
    "legacy": "standalone/bl-memory-plugin/apps/MemoryCommands.js",
    "kind": "composition",
    "reason": "Standalone host compatibility re-export",
    "reviewedSha256": "963c6369ab85ad22ad18a8d93f5f40c7636c5b7778739782ec7f6d5b7384d879"
  },
  {
    "legacy": "standalone/bl-memory-plugin/index.js",
    "kind": "composition",
    "reason": "Host module loader and runtime assembly",
    "reviewedSha256": "1de7d4b9e6e2bce2b92bede1df4f3fe2cbf709ba09daeb5363b6ff700874d5db"
  }
];
export const retiredModules = [
  { legacy: 'standalone/bl-dice-plugin/guoba.support.js', reason: 'Standalone dice settings moved to the same native console; duplicate Guoba entry removed', evidence: 'docs/console-policy-config-2026-10-16.md' },
  { legacy: 'models/Guoba/schemas/memory.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/tracking.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/dice.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/basic.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/permission.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/reasoning.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/persona.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/messagePipeline.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/riskControl.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/groupGuard.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/groupNotice.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'models/Guoba/schemas/aiModels.js', reason: 'Configuration editing moved to the native console; duplicate Guoba schema removed', evidence: 'docs/console-guoba-migration.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/api/feed.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/api/homefeed.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/api/sub_comment.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/config/config.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/sign/X-S-Common.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
  { legacy: 'functions/functions_tools/xiaohongshu/sign/X-S.js', reason: 'Unused Xiaohongshu subtree; no runtime imports or tool registration', evidence: 'docs/architecture/migrations/phase-8.md' },
];
export function verifyRetirements(registry, currentPaths, baselineFiles) {
  const present = new Set(currentPaths);
  const baselineBusiness = new Set(baselineFiles.filter(file => file.category === 'business' && file.language === 'js').map(file => file.path));
  return registry.map(item => ({ ...item, verifiedAbsent: !present.has(item.legacy) && baselineBusiness.has(item.legacy) && Boolean(item.reason?.trim()) && Boolean(item.evidence?.trim()) }));
}
export function classify(path) {
  if (/^(?:docs\/replays|reports)\//.test(path)) return 'vendor-generated-data';
  if (/(?:^|\/)(?:node_modules|vendor|dist|coverage|data)(?:\/|$)/.test(path)) return 'vendor-generated-data';
  if (/\.d\.(?:ts|mts|cts)$/.test(path)) return 'type-declaration';
  if (/(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|\.(?:test|spec)\./.test(path)) return 'tests';
  if (/(?:^|\/)(?:examples?|samples?)(?:\/|$)/.test(path)) return 'examples';
  if (path.startsWith('console/frontend/')) return 'frontend';
  if (/^(?:scripts\/|.*\.config\.)/.test(path)) return 'tooling';
  if (/^(?:index\.js|guoba\.support\.js|standalone\/)/.test(path)) return 'entry';
  return 'business';
}
// Count lines touched by non-comment tokens, including code inside multiline literals.
export function codeLines(text) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const starts = ts.computeLineStarts(text);
  const lineAt = (position) => { let lo = 0, hi = starts.length; while (lo + 1 < hi) { const mid = (lo + hi) >>> 1; if (starts[mid] <= position) lo = mid; else hi = mid; } return lo; };
  const lines = new Set();
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    for (let line = lineAt(scanner.getTokenPos()); line <= lineAt(Math.max(scanner.getTokenPos(), scanner.getTextPos() - 1)); line++) lines.add(line);
  }
  return lines.size;
}
function entry(path, text) {
  const source = path.endsWith('.vue') ? [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n') : text;
  return { path, category: classify(path), language: /\.(?:ts|mts|cts)$/.test(path) ? 'ts' : path.endsWith('.vue') ? 'vue-script' : 'js', codeLines: codeLines(source), bytes: Buffer.byteLength(text) };
}
function paths(args) { return execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(path => /\.(?:[cm]?[jt]s|vue)$/.test(path)); }
function structure(files) {
  const hostMembers = new Set(); let hostReferences = 0, globalAccesses = 0, bridgeReferences = 0;
  for (const item of files.filter(item => item.category === 'business')) {
    const text = readFileSync(item.path, 'utf8');
    const file = ts.createSourceFile(item.path, text, ts.ScriptTarget.Latest, true);
    const visit = node => {
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isIdentifier(node.expression) && node.expression.text === 'host') { hostReferences++; hostMembers.add(node.name.text); }
        if (ts.isIdentifier(node.expression) && ['global', 'globalThis', 'Bot', 'redis'].includes(node.expression.text)) globalAccesses++;
        if (ts.isIdentifier(node.expression) && node.expression.text === 'pluginBridge') bridgeReferences++;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { hostMemberCount: hostMembers.size, hostReferences, globalPropertyAccesses: globalAccesses, pluginBridgePropertyReferences: bridgeReferences, method: 'AST direct named receiver references; alias and computed accesses are not inferred' };
}
export function verifyCompatibility(item, source) {
  if (item.kind === 'composition') return createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex') === item.reviewedSha256;
  const file = ts.createSourceFile(item.legacy, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const emitted = [item.implementation, ...(item.additionalImplementations || [])].map(path => resolve(path.replace(/^src\//, 'dist/backend/').replace(/\.ts$/, '.js')));
  return file.parseDiagnostics.length === 0 && file.statements.length > 0 && file.statements.every(statement =>
    ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) &&
    emitted.includes(resolve(item.legacy, '..', statement.moduleSpecifier.text)));
}
export function discoveredDebt(baselineFiles, currentFiles) {
  const known = new Set(baselineFiles.map(file => file.path));
  const discovered = currentFiles.filter(file => file.category === 'business' && file.language === 'js' && !known.has(file.path));
  return { modules: discovered.length, codeLines: discovered.reduce((sum, file) => sum + file.codeLines, 0), paths: discovered.map(file => file.path) };
}
export function report() {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const files = [...new Set(paths(['ls-files', '-z', '--cached', '--others', '--exclude-standard']))].filter(path => existsSync(path)).sort().map(path => entry(path, readFileSync(path, 'utf8')));
  const registered = migrations.map(item => ({ ...item, owner: 'shiloh-core maintainers', present: [item.implementation, ...(item.additionalImplementations || []), ...(item.adapter ? [item.adapter] : [])].every(path => files.some(file => file.path === path)), thinWrapper: existsSync(item.legacy) && verifyCompatibility(item, readFileSync(item.legacy, 'utf8')) }));
  const completed = new Set(registered.filter(item => item.present && item.thinWrapper).map(item => item.legacy));
  const classifiedFiles = files.map(file => completed.has(file.path) ? { ...file, category: 'compatibility' } : file);
  const summarize = list => list.reduce((result, item) => { const key = `${item.category}:${item.language}`; const value = result[key] ??= { files: 0, codeLines: 0, bytes: 0 }; value.files++; value.codeLines += item.codeLines; value.bytes += item.bytes; return result; }, {});
  const business = files.filter(file => file.category === 'business' && !completed.has(file.path));
  const js = business.filter(file => file.language === 'js').reduce((sum, file) => sum + file.codeLines, 0);
  const tsLines = business.filter(file => file.language === 'ts').reduce((sum, file) => sum + file.codeLines, 0);
  const retired = verifyRetirements(retiredModules, files.map(file => file.path), baseline.files).map(item => ({ ...item, evidencePresent: existsSync(item.evidence), verifiedAbsent: item.verifiedAbsent && existsSync(item.evidence) }));
  const retiredPaths = new Set(retired.filter(item => item.verifiedAbsent).map(item => item.legacy));
  const remaining = baseline.files.filter(file => file.category === 'business' && file.language === 'js' && !completed.has(file.path) && !retiredPaths.has(file.path));
  return { baselineCommit: baseline.commit, metricVersion: baseline.metricVersion, current: summarize(classifiedFiles), compatibilityEntries: classifiedFiles.filter(file => file.category === 'compatibility'), discoveredBusinessJsDebt: discoveredDebt(baseline.files, classifiedFiles), businessJsCodeLinePercent: 100 * js / (js + tsLines), baselineRemaining: { modules: remaining.length, codeLines: remaining.reduce((sum, file) => sum + file.codeLines, 0), paths: remaining.map(file => file.path) }, registeredMigrations: registered, registeredBootstrapEntries: bootstrapEntries.map(item => ({ ...item, owner: 'shiloh-core maintainers', present: existsSync(item.legacy), reviewed: existsSync(item.legacy) && verifyCompatibility(item, readFileSync(item.legacy, 'utf8')) })), toolingJsEntries: classifiedFiles.filter(file => file.category === 'tooling' && file.language === 'js'), retiredModules: retired, unregisteredMissingBaseline: remaining.filter(file => !existsSync(file.path)).map(file => file.path), structure: { ...structure(files), sourceBoundaryViolations: checkTree().length }, limitations: 'Registered re-export wrappers are AST-validated; composition shims require exact reviewed SHA256 and both adapter/application TS sources. Explicit retirements require a registered reason/evidence and verified absent baseline files; arbitrary deletion still counts as remaining debt. Newly discovered JS debt is separate from the immutable baseline; typecheck, behavior tests and runtime wiring are separate required gates. Vue measures script blocks only. Git language percentage is not this metric.' };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write-baseline')) {
    const files = paths(['ls-tree', '-r', '--name-only', '-z', baselineCommit]).sort().map(path => entry(path, execFileSync('git', ['show', `${baselineCommit}:${path}`], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })));
    writeFileSync(baselinePath, JSON.stringify({ metricVersion: 1, commit: baselineCommit, method: 'TypeScript scanner non-comment token lines; Vue script blocks only; fixed Git source inventory including JS/MJS/CJS/TS/Vue', files }, null, 2) + '\n');
  } else console.log(JSON.stringify(report(), null, 2));
}
