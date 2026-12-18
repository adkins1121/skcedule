// The Help page (/help): short questions and answers in plain words.
// Many readers are grandparents, so keep each answer short, use the words they see on screen,
// and put steps in a numbered list. Each question has an id so other screens and the weekly
// email can link straight to it, e.g. /help#phone-calendar.
import { esc } from './ui.js';

// `ctx` is { supportEmail } — answers that mention contacting us only say so when an inbox is set.
export const FAQ = [
  {
    id: 'viewing',
    title: 'If someone sent you a link',
    items: [
      {
        id: 'no-app',
        q: 'Do I need an app, an account or a password?',
        a: () => `<p><strong>No.</strong> Just tap the link you were sent. The schedule opens in your phone’s web browser.</p>
          <p>There is nothing to download and nothing to sign in to.</p>`,
      },
      {
        id: 'find-again',
        q: 'How do I find the schedule again later?',
        a: () => `<p>Keep the text or email that has the link, and tap it again any time.</p>
          <p>To make it one tap, save it to your home screen like an app:</p>
          <ol class="how-list">
            <li>Open the calendar link.</li>
            <li>Scroll to the bottom and tap <strong>Add to home screen</strong>.</li>
            <li>Follow the short steps it shows for your phone.</li>
          </ol>`,
      },
      {
        id: 'up-to-date',
        q: 'Is this the latest schedule?',
        a: () => `<p><strong>Yes.</strong> The link always shows the latest schedule. You never need a new link.</p>
          <p>When a coach changes a time in TeamSnap or another team app, the change shows up here by itself, usually within 15 minutes.</p>
          <p>Already have the page open? Tap <strong>Refresh</strong> at the bottom.</p>`,
      },
      {
        id: 'phone-calendar',
        q: 'How do I put the games in my phone’s calendar?',
        a: () => `<p>You don’t have to. The link works fine on its own. But if you like using your phone’s calendar:</p>
          <ol class="how-list">
            <li>Open the calendar link.</li>
            <li>Near the top, tap <strong>Add to my calendar</strong>.</li>
            <li>Tap the calendar you use: <strong>Apple Calendar</strong> on an iPhone, <strong>Google Calendar</strong> on most Android phones, or <strong>Outlook</strong>.</li>
            <li>When your phone asks, tap <strong>Subscribe</strong> or <strong>Add</strong>.</li>
          </ol>
          <p>You only do this once. New games and changes come in by themselves.</p>
          <p class="small muted">Phone calendars can take a few hours to catch up. For a last-minute change, open the link.</p>`,
      },
      {
        id: 'twice',
        q: 'Why do I see some games twice?',
        a: () => `<p>The same games were probably added to your phone’s calendar two ways, for example once from a team app and once from skcedule.</p>
          <p>Keep one and remove the other in your phone’s calendar settings. If you’re not sure which, ask the parent who sent you the link.</p>`,
      },
      {
        id: 'change-game',
        q: 'Can I change or add a game?',
        a: () => `<p>No. The link you were sent is <strong>view only</strong>, so nothing can be changed by accident.</p>
          <p>If something looks wrong, tell the parent who sent you the link.</p>`,
      },
      {
        id: 'weekly-email',
        q: 'What is the weekly email, and how do I stop it?',
        a: () => `<p>It’s one email every Sunday evening with the week’s games, times and places. You only get it if you asked for it on the <strong>Weekly plan</strong> tab.</p>
          <p>To stop it, tap <strong>Unsubscribe</strong> at the bottom of any weekly email. The link and your phone’s calendar keep working.</p>`,
      },
      {
        id: 'lost-link',
        q: 'I lost the link. How do I get it back?',
        a: () => `<p>Ask the parent who sent it. They can send it again in a few seconds.</p>
          <p>If an email address was saved on the calendar, you can also go to the <a href="/" data-link>skcedule home page</a> and use <strong>Lost your link?</strong></p>`,
      },
    ],
  },
  {
    id: 'organizing',
    title: 'If you set up the calendar',
    items: [
      {
        id: 'team-apps',
        q: 'How does it stay up to date with TeamSnap, GameChanger and other apps?',
        a: () => `<p>You connect each team’s calendar link once. After that, skcedule checks it again whenever someone opens the schedule (at most every 15 minutes) and brings in new games, time changes and cancellations.</p>
          <p>To find the link, look in the team app for <strong>Subscribe</strong>, <strong>Sync to calendar</strong> or <strong>Export calendar</strong>, and copy the link. It often starts with <em>webcal://</em> or <em>https://</em>.</p>
          <p>If a team link stops working, the calendar shows a warning and keeps the last games it saved, so nothing disappears.</p>`,
      },
      {
        id: 'share',
        q: 'How do I share the calendar with grandparents?',
        a: () => `<ol class="how-list">
            <li>Open your calendar.</li>
            <li>Tap <strong>Share calendar</strong>.</li>
            <li>Tap <strong>Copy link</strong> or <strong>Send by text or email</strong>.</li>
          </ol>
          <p>Send that one link. It always shows the latest schedule, and they can’t change anything.</p>`,
      },
      {
        id: 'password',
        q: 'I forgot the editing password.',
        a: () => `<ol class="how-list">
            <li>Open your calendar and tap <strong>Parents: edit</strong>.</li>
            <li>Tap <strong>Forgot password?</strong></li>
            <li>Type the recovery code you saved when you made the calendar, then choose a new password.</li>
          </ol>
          <p>The viewing link keeps working, so relatives don’t notice a thing.</p>`,
      },
      {
        id: 'privacy',
        q: 'Who can see our schedule?',
        a: (ctx) => `<p><strong>Only people who have the link.</strong> The link is long and random, so nobody can guess it, and skcedule pages are hidden from Google and other search engines.</p>
          <p>People with the link can look but not change anything. Changes need the editing password.</p>
          <p>Anyone you forward the link to can see the schedule, so share it only with family and friends you trust.${ctx.supportEmail ? ` If it reaches the wrong person, <a href="mailto:${esc(ctx.supportEmail)}">email us</a> and we’ll help.` : ''}</p>`,
      },
    ],
  },
];

// Returns the page body (everything inside <main>).
export function faqSections(ctx = {}) {
  return FAQ.map((group) => `
    <section class="faq-group" aria-labelledby="faq-${group.id}">
      <h2 id="faq-${group.id}">${esc(group.title)}</h2>
      ${group.items.map((item) => `
      <details class="faq" id="${item.id}"${ctx.open === item.id ? ' open' : ''}>
        <summary><span class="faq-q">${esc(item.q)}</span><span class="faq-icon" aria-hidden="true"></span></summary>
        <div class="faq-a">${item.a(ctx)}</div>
      </details>`).join('')}
    </section>`).join('');
}

export function helpContact(ctx = {}) {
  return `
    <section class="panel faq-help" aria-labelledby="faq-still">
      <h2 id="faq-still">Still need help?</h2>
      <p>Ask the parent who shared the calendar. They can see how it’s set up.</p>
      ${ctx.supportEmail ? `<p>Or email us. Tell us what you tapped and what you saw, and we’ll write back.</p>
      <a class="btn navy" href="mailto:${esc(ctx.supportEmail)}?subject=${encodeURIComponent('Help with skcedule')}">Email skcedule help</a>
      <p class="small muted">${esc(ctx.supportEmail)}</p>` : ''}
    </section>`;
}
