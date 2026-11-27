/** Graph's answers as the tests give them, in Graph's own shapes. */

export const graphEvents = [
  {
    id: 'e1',
    subject: 'Standup',
    body: { contentType: 'text', content: 'Daily.' },
    start: { dateTime: '2026-10-24T09:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-10-24T09:15:00.0000000', timeZone: 'UTC' },
    isAllDay: false,
    isCancelled: false,
    showAs: 'busy',
    location: { displayName: 'Room 1' },
    attendees: [
      { emailAddress: { address: 'B@example.com' } },
      { emailAddress: { address: 'a@example.com' } },
    ],
    onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/1' },
    originalStartTimeZone: 'Europe/London',
  },
  {
    id: 'e2',
    subject: 'Offsite',
    start: { dateTime: '2026-10-26T00:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-10-27T00:00:00.0000000', timeZone: 'UTC' },
    isAllDay: true,
    isCancelled: false,
    showAs: 'tentative',
    // A Windows zone name, as events made in Outlook have: mapped to its IANA zone.
    originalStartTimeZone: 'Pacific Standard Time',
  },
];

export const graphMessages = ['m1', 'm2'].map((id) => ({
  id,
  subject: `Project ${id}`,
  from: { emailAddress: { name: 'Ann', address: 'Ann@example.com' } },
  toRecipients: [{ emailAddress: { address: 'owner@example.com' } }],
  ccRecipients: [],
  receivedDateTime: '2026-10-20T09:00:00Z',
  bodyPreview: `About the project, ${id}`,
  body: { contentType: 'text', content: `The project, ${id}.` },
  hasAttachments: false,
  parentFolderId: 'folder-inbox',
}));
