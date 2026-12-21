import { defineSupportAction } from 'simplesupport';
import { z } from 'zod';

const requestFollowUp = defineSupportAction({
  name: 'request_follow_up',
  description: 'Add an operator follow-up request to a product issue.',
  input: z.strictObject({ number: z.number().int().positive(), reason: z.string().trim().min(1).max(500) }),
  run: ({ number, reason }, { issues }) => issues.comment({
    number,
    body: `Operator follow-up requested.\n\n${reason}`,
  }),
});

const officeClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', weekday: 'short', hour: 'numeric', hourCycle: 'h23',
});

export default {
  products: [{
    id: 'example',
    name: 'Example',
    aliases: [],
    supportEmail: process.env.SUPPORT_MAILBOX,
    forwardingRef: 'example-operator',
    ticket: { type: 'github', repository: 'your-org/private-support', label: 'example' },
    actions: ['get_issue', 'create_issue', 'comment_on_issue', 'update_issue', 'request_follow_up'],
    isOpen(now) {
      const parts = Object.fromEntries(officeClock.formatToParts(now).map(({ type, value }) => [type, value]));
      return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(parts.weekday) && Number(parts.hour) >= 9 && Number(parts.hour) < 17;
    },
  }],
  numbers: { '+15550100100': ['example'] },
  actions: [requestFollowUp],
};
