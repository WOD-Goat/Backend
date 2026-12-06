/**
 * Admin campaign endpoints (behind adminAuth, routed in modules/admin/routes).
 * Only send and resume send pushes, through ./campaignSend. Errors are logged
 * without the error object, which could quote stored values such as push tokens.
 */
import type { Request, Response } from 'express';
import type { AdminRequest } from '../../middleware/adminAuth';
import { confirmToken, parseAudience, parseMessage } from './audience';
import {
  CAMPAIGN_TTL_MS,
  RECIPIENTS_PAGE_SIZE,
  checkReceiptsReady,
  chunkEntries,
  encodeListCursor,
  initialProgress,
  logFailure,
  parseListCursor,
  toBatches,
  toCampaignUser,
  toCampaignView,
  toExcludedChunks,
  type ListPosition,
  type ListedEntry,
  type RecipientKind,
  type SendRejection,
} from './campaign';
import CampaignModel from './campaignModel';
import { checkReceipts, receiptSettings } from './campaignReceipts';
import { sendPendingBatches, sendSettings } from './campaignSend';
import { resolveRecipients } from './recipients';

/** Generated ids are alphanumeric. Anything else could address another doc. */
const CAMPAIGN_ID = /^[A-Za-z0-9]{1,128}$/;

function reject(res: Response, code: string, message: string, extra?: Record<string, unknown>): void {
  res.status(400).json({ success: false, code, message, ...extra });
}

async function findCampaign(id: string) {
  return CAMPAIGN_ID.test(id) ? CampaignModel.get(id) : null;
}

const notFound = (res: Response) => {
  res.status(404).json({ success: false, message: 'Campaign not found' });
};

const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 100;

const SEND_REJECTIONS: Record<SendRejection, { status: number; message: string }> = {
  CAMPAIGN_NOT_DRAFT: { status: 409, message: 'The campaign is already sending or sent' },
  CAMPAIGN_EXPIRED: { status: 410, message: 'The draft has expired' },
  CONFIRMATION_MISMATCH: { status: 409, message: 'The confirmation does not match the draft' },
};

type CampaignRequest = AdminRequest & Request<{ id: string }>;

/** The response of send and continue: status and progress as stored now. */
async function answerProgress(res: Response, id: string): Promise<void> {
  const campaign = await CampaignModel.get(id);
  if (!campaign) throw new Error('Campaign is missing');
  const { status, progress } = toCampaignView(id, campaign);
  res.status(200).json({ success: true, campaign: { status, progress } });
}

/** Up to a page of entries from `start`, and where the next page begins. */
async function readEntries(id: string, kind: RecipientKind, chunkCount: number, cursor: unknown) {
  const collection = kind === 'included' ? 'batches' : 'excluded';
  const entries: ListedEntry[] = [];
  let { chunk, offset }: ListPosition = parseListCursor(kind, cursor, chunkCount);

  while (chunk < chunkCount) {
    const rows = chunkEntries(kind, await CampaignModel.getChunk(id, collection, chunk));
    // Only a cursor can point past the end of a chunk. It is unknown, so the
    // list starts over.
    if (offset > 0 && offset >= rows.length) {
      chunk = 0;
      offset = 0;
      continue;
    }

    const taken = rows.slice(offset, offset + RECIPIENTS_PAGE_SIZE - entries.length);
    entries.push(...taken);
    offset += taken.length;
    if (offset >= rows.length) {
      chunk++;
      offset = 0;
    }
    if (entries.length >= RECIPIENTS_PAGE_SIZE) break;
  }

  const nextCursor = chunk < chunkCount ? encodeListCursor(kind, { chunk, offset }) : null;
  return { entries, nextCursor };
}

class CampaignController {
  // POST /api/admin/notifications/campaigns
  // Body: { title, body, audience }. Saves a draft; sends nothing.
  static async create(req: AdminRequest, res: Response): Promise<void> {
    try {
      const { title, body, audience } = req.body ?? {};

      const message = parseMessage(title, body);
      if (!message.ok) return reject(res, 'INVALID_MESSAGE', message.error);
      const parsed = parseAudience(audience);
      if (!parsed.ok) return reject(res, 'INVALID_AUDIENCE', parsed.error);

      const createdAt = new Date();
      const resolved = await resolveRecipients(parsed.value, createdAt);
      if (!resolved.ok) {
        if (resolved.code === 'UNKNOWN_USERS') {
          return reject(res, resolved.code, 'Some users do not exist', {
            unknownUserIds: resolved.unknownUserIds,
          });
        }
        return reject(res, resolved.code, 'The audience has too many recipients');
      }

      const { recipients, messages, excluded, counts, users } = resolved.value;
      const id = CampaignModel.newId();
      const batches = toBatches(messages);
      const excludedChunks = toExcludedChunks(excluded);
      const draft = {
        status: 'draft' as const,
        audience: parsed.value,
        title: message.value.title,
        body: message.value.body,
        createdAt,
        expiresAt: new Date(createdAt.getTime() + CAMPAIGN_TTL_MS),
        confirmToken: confirmToken(id, recipients, message.value.title, message.value.body),
        counts,
      };

      await CampaignModel.createDraft(
        id,
        {
          ...draft,
          createdBy: req.admin?.email ?? null,
          sendStartedAt: null,
          completedAt: null,
          progress: initialProgress(counts.deliverable),
          batchCount: batches.length,
          excludedChunkCount: excludedChunks.length,
        },
        batches,
        excludedChunks
      );

      // In stored order, so the previews are the first page of each list.
      const included = batches.flatMap((batch) => batch.messages.flatMap(({ uids }) => uids));

      res.status(201).json({
        success: true,
        campaign: {
          id,
          ...draft,
          createdAt: draft.createdAt.toISOString(),
          expiresAt: draft.expiresAt.toISOString(),
          recipientsPreview: included
            .slice(0, RECIPIENTS_PAGE_SIZE)
            .map((uid) => toCampaignUser(uid, users.get(uid))),
          excludedPreview: excluded
            .slice(0, RECIPIENTS_PAGE_SIZE)
            .map(({ uid, reason }) => ({ ...toCampaignUser(uid, users.get(uid)), reason })),
        },
      });
    } catch (error) {
      logFailure('createCampaign', error);
      res.status(500).json({ success: false, message: 'Failed to create campaign' });
    }
  }

  // POST /api/admin/notifications/campaigns/:id/send
  // Body: { confirmToken, recipientCount }. Sends the frozen list of a draft.
  static async send(req: CampaignRequest, res: Response): Promise<void> {
    try {
      const startedAt = sendSettings.now();
      const { id } = req.params;
      if (!CAMPAIGN_ID.test(id)) return notFound(res);

      const { confirmToken: confirmation, recipientCount } = req.body ?? {};
      const by = req.admin?.email ?? null;
      const started = await CampaignModel.startSend(
        id,
        { confirmToken: confirmation, recipientCount },
        startedAt,
        by
      );
      if (!started.ok) {
        if (started.code === 'NOT_FOUND') return notFound(res);
        const { status, message } = SEND_REJECTIONS[started.code];
        res.status(status).json({ success: false, code: started.code, message });
        return;
      }

      if (started.campaign.status === 'sending') {
        await sendPendingBatches(id, started.campaign, by, startedAt);
      }
      await answerProgress(res, id);
    } catch (error) {
      logFailure('sendCampaign', error);
      res.status(500).json({ success: false, message: 'Failed to send campaign' });
    }
  }

  // POST /api/admin/notifications/campaigns/:id/continue
  static async resume(req: CampaignRequest, res: Response): Promise<void> {
    try {
      const startedAt = sendSettings.now();
      const { id } = req.params;
      const campaign = await findCampaign(id);
      if (!campaign) return notFound(res);
      if (campaign.status !== 'sending') {
        res.status(409).json({
          success: false,
          code: 'CAMPAIGN_NOT_SENDING',
          message: 'The campaign is not being sent',
        });
        return;
      }

      await sendPendingBatches(id, campaign, req.admin?.email ?? null, startedAt);
      await answerProgress(res, id);
    } catch (error) {
      logFailure('continueCampaign', error);
      res.status(500).json({ success: false, message: 'Failed to continue campaign' });
    }
  }

  // GET /api/admin/notifications/campaigns/:id
  static async get(req: Request<{ id: string }>, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campaign = await findCampaign(id);
      if (!campaign) return notFound(res);

      res.status(200).json({ success: true, campaign: toCampaignView(id, campaign) });
    } catch (error) {
      logFailure('getCampaign', error);
      res.status(500).json({ success: false, message: 'Failed to fetch campaign' });
    }
  }

  // GET /api/admin/notifications/campaigns/:id/recipients?kind=included|excluded&cursor=
  static async listRecipients(req: Request<{ id: string }>, res: Response): Promise<void> {
    try {
      const { kind = 'included', cursor } = req.query;
      if (kind !== 'included' && kind !== 'excluded') {
        res.status(400).json({ success: false, message: 'kind must be included or excluded' });
        return;
      }

      const { id } = req.params;
      const campaign = await findCampaign(id);
      if (!campaign) return notFound(res);

      const chunkCount: number = kind === 'included' ? campaign.batchCount : campaign.excludedChunkCount;
      const { entries, nextCursor } = await readEntries(id, kind, chunkCount, cursor);
      const users = await CampaignModel.readUserNames(entries.map(({ uid }) => uid));

      res.status(200).json({
        success: true,
        items: entries.map(({ uid, ...entry }) => ({ ...toCampaignUser(uid, users.get(uid)), ...entry })),
        nextCursor,
      });
    } catch (error) {
      logFailure('listCampaignRecipients', error);
      res.status(500).json({ success: false, message: 'Failed to fetch campaign recipients' });
    }
  }

  // POST /api/admin/notifications/campaigns/:id/receipts
  static async receipts(req: Request<{ id: string }>, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const campaign = await findCampaign(id);
      if (!campaign) return notFound(res);

      const early = checkReceiptsReady(campaign, receiptSettings.now());
      if (early) {
        res.status(409).json({
          success: false,
          code: 'TOO_EARLY',
          message: 'Delivery cannot be checked yet',
          availableAt: early.availableAt,
        });
        return;
      }

      const { delivered, errors, tokensRemoved, pending } = await checkReceipts(id);
      res.status(200).json({ success: true, delivered, errors, tokensRemoved, pending });
    } catch (error) {
      logFailure('checkCampaignReceipts', error);
      res.status(500).json({ success: false, message: 'Failed to check delivery' });
    }
  }

  // GET /api/admin/notifications/campaigns?limit=&cursor=
  static async list(req: Request, res: Response): Promise<void> {
    try {
      const { limit: rawLimit, cursor } = req.query;
      // 0 stands for any value that is not a whole number.
      const limit =
        rawLimit === undefined
          ? LIST_LIMIT_DEFAULT
          : typeof rawLimit === 'string' && /^\d{1,9}$/.test(rawLimit)
            ? Number(rawLimit)
            : 0;
      if (limit < 1 || limit > LIST_LIMIT_MAX) {
        res.status(400).json({ success: false, message: `limit must be between 1 and ${LIST_LIMIT_MAX}` });
        return;
      }
      if (cursor !== undefined && (typeof cursor !== 'string' || !CAMPAIGN_ID.test(cursor))) {
        res.status(400).json({ success: false, message: 'cursor is not valid' });
        return;
      }

      const rows = await CampaignModel.list(limit, cursor ?? null);
      const page = rows.slice(0, limit);
      res.status(200).json({
        success: true,
        items: page.map(({ id, data }) => toCampaignView(id, data)),
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
      });
    } catch (error) {
      logFailure('listCampaigns', error);
      res.status(500).json({ success: false, message: 'Failed to fetch campaigns' });
    }
  }
}

export default CampaignController;
