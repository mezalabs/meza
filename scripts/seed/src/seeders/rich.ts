import { UploadPurpose } from '../../../../client/gen/meza/v1/media_pb.ts';
import type { SeedConfig } from '../lib/config.ts';
import {
  bigLog,
  drawPng,
  emojiPng,
  fakeExe,
  gradientPng,
  LOGO_SVG,
  mp4Clip,
  silentMp3,
  smallPdf,
  svgThumbPng,
  TEXT_FILES,
} from '../lib/fixtures.ts';
import { S1_CH_GENERAL, S1_CH_PREVIEWS, S1_ROLE_ADMIN, S1_ROLE_MOD, SERVER1_ID } from '../lib/ids.ts';
import { log, logIndent } from '../lib/log.ts';
import { type SeedFile, uploadEncrypted, uploadPlainImage } from '../lib/media.ts';
import { createChatClient } from '../lib/rpc.ts';
import type { ChannelKeyInfo } from './channel-keys.ts';
import { sendEncrypted } from './messages.ts';
import type { SeededUser } from './users.ts';

const MiB = 1024 * 1024;

/**
 * Custom emoji on "Meza Dev", and #general messages for the message menus to
 * act on: custom emoji in text and reactions, a message with many reactions,
 * links, an invite link, and user and role mentions.
 */
export async function seedEmojiAndMenus(
  config: SeedConfig,
  users: Record<string, SeededUser>,
  channelKeys: Map<string, ChannelKeyInfo>,
  inviteCode: string,
): Promise<void> {
  const { alice, bob, charlie } = users;
  const general = channelKeys.get(S1_CH_GENERAL)!;

  log('Creating custom emoji...');
  const aliceChat = createChatClient(config, alice.accessToken);
  const emoji: Record<string, string> = {};
  const defs = [
    ['meza_party', emojiPng([250, 200, 40], 'smile')],
    ['ship_it', emojiPng([40, 170, 90], 'check')],
    ['seed_heart', emojiPng([230, 60, 80], 'heart')],
  ] as const;
  for (const [name, png] of defs) {
    const attachmentId = await uploadPlainImage(config, alice, UploadPurpose.SERVER_EMOJI, `${name}.png`, png);
    const res = await aliceChat.createEmoji({ serverId: SERVER1_ID, name, attachmentId });
    emoji[name] = `<:${name}:${res.emoji!.id}>`;
    logIndent(`:${name}: ... created`);
  }

  log('Sending messages for the menus...');
  const party = await sendEncrypted(
    config,
    alice,
    general,
    `Release party tonight ${emoji.meza_party} Who's in?`,
  );
  const reactions: Array<[SeededUser, string]> = [
    [alice, '🎉'],
    [bob, '🎉'],
    [charlie, '🎉'],
    [bob, '👍'],
    [charlie, '❤️'],
    [bob, '😂'],
    [charlie, emoji.meza_party],
    [bob, emoji.seed_heart],
    [alice, emoji.ship_it],
  ];
  for (const [user, e] of reactions) {
    await createChatClient(config, user.accessToken).addReaction({
      channelId: general.channelId,
      messageId: party,
      emoji: e,
    });
  }

  await sendEncrypted(
    config,
    bob,
    general,
    'Links for the release: https://example.com/changelog, the [migration guide](https://example.com/docs/migrate) and <https://example.org/status>.',
  );
  await sendEncrypted(
    config,
    alice,
    general,
    `Invite the beta testers with this link: ${config.webOrigin}/invite/${inviteCode}`,
  );
  await sendEncrypted(
    config,
    charlie,
    general,
    `<@${bob.id}> can you review the emoji PR? ${emoji.ship_it}${emoji.ship_it}`,
    { mentionedUserIds: [bob.id] },
  );
  await sendEncrypted(
    config,
    bob,
    general,
    `<@&${S1_ROLE_MOD}> and <@&${S1_ROLE_ADMIN}>: I'm rotating the #random key today. Thanks <@${alice.id}> ${emoji.seed_heart}`,
    { mentionedRoleIds: [S1_ROLE_MOD, S1_ROLE_ADMIN], mentionedUserIds: [alice.id] },
  );
  logIndent('#general ... 5 messages (9 reactions, links, invite link, mentions)');
}

/**
 * #previews (seeded as #files): one or more attachments of every kind the
 * viewer previews, plus a spoilered image and executables that must stay
 * download-only. Each is encrypted with its own file key, as the client does.
 */
export async function seedAttachments(
  config: SeedConfig,
  users: Record<string, SeededUser>,
  channelKeys: Map<string, ChannelKeyInfo>,
): Promise<void> {
  const { alice, bob, charlie } = users;
  const channel = channelKeys.get(S1_CH_PREVIEWS)!;

  log('Uploading attachments...');
  const post = async (sender: SeededUser, text: string, files: SeedFile[]) => {
    const attachments = [];
    for (const f of files) attachments.push(await uploadEncrypted(config, sender, channel, f));
    await sendEncrypted(config, sender, channel, text, { attachments });
    logIndent(`${files.map((f) => f.filename).join(', ')}`);
  };

  const image = (
    filename: string,
    w: number,
    h: number,
    from: [number, number, number],
    to: [number, number, number],
    spoiler = false,
  ): SeedFile => {
    const png = gradientPng(w, h, from, to);
    return {
      filename,
      contentType: 'image/png',
      bytes: png,
      thumb: png, // under the client's 500 px thumbnail size already
      micro: gradientPng(20, Math.round((20 * h) / w), from, to),
      width: w,
      height: h,
      spoiler,
    };
  };

  await post(alice, 'The new dashboard', [image('dashboard.png', 480, 300, [91, 101, 232], [236, 72, 153])]);
  await post(bob, 'Spoiler: the new login screen', [
    image('login-screen.png', 360, 240, [245, 158, 11], [239, 68, 68], true),
  ]);

  const frame = drawPng(160, 120, (x, y) => [(x * 255) / 160, (y * 255) / 120, 128, 255]);
  await post(charlie, 'Screen recording of the bug', [
    {
      filename: 'bug-repro.mp4',
      contentType: 'video/mp4',
      bytes: mp4Clip(),
      thumb: frame,
      micro: drawPng(20, 15, (x, y) => [(x * 255) / 20, (y * 255) / 15, 128, 255]),
      width: 160,
      height: 120,
    },
  ]);
  await post(alice, 'New notification sound (2 s, silent placeholder)', [
    { filename: 'notification.mp3', contentType: 'audio/mpeg', bytes: silentMp3(2) },
  ]);

  // Content types are what Chrome on Linux reports: note .ts is video/mp2t.
  await post(bob, 'Code for review', [
    { filename: 'useDebounce.ts', contentType: 'video/mp2t', bytes: TEXT_FILES['useDebounce.ts'] },
    { filename: 'ratelimit.go', contentType: 'text/x-go', bytes: TEXT_FILES['ratelimit.go'] },
    { filename: 'summarize.py', contentType: 'text/x-python', bytes: TEXT_FILES['summarize.py'] },
  ]);
  await post(charlie, 'Release notes and config', [
    { filename: 'README.md', contentType: 'text/markdown', bytes: TEXT_FILES['README.md'] },
    { filename: 'config.json', contentType: 'application/json', bytes: TEXT_FILES['config.json'] },
  ]);
  await post(alice, "Last night's server log (over 2 MB, so the viewer shows only its start)", [
    { filename: 'server.log', contentType: 'text/x-log', bytes: bigLog(2.2 * MiB) },
  ]);
  await post(bob, 'Deploy script: the viewer shows it, never runs it', [
    { filename: 'deploy.sh', contentType: 'application/x-shellscript', bytes: TEXT_FILES['deploy.sh'] },
  ]);
  await post(charlie, 'Logo and the design review', [
    {
      filename: 'logo.svg',
      contentType: 'image/svg+xml',
      bytes: new TextEncoder().encode(LOGO_SVG),
      thumb: svgThumbPng(),
      micro: drawPng(20, 20, () => [91, 101, 232, 255]),
      width: 120,
      height: 120,
    },
    {
      filename: 'design-review.pdf',
      contentType: 'application/pdf',
      bytes: smallPdf('Design review', 'A one-page PDF generated by scripts/seed.'),
    },
  ]);
  // Executables must get a plain download card, never a preview: one real
  // PE header, and a PNG whose name ends in .exe.
  await post(alice, 'Installers: both must be download-only', [
    { filename: 'setup.exe', contentType: 'application/x-msdownload', bytes: fakeExe() },
    {
      filename: 'screenshot.png.exe',
      contentType: 'image/png',
      bytes: gradientPng(64, 64, [0, 0, 0], [80, 80, 80]),
    },
  ]);
}
