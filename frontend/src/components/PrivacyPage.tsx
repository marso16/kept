import { Wordmark } from "./Logo";

/**
 * How Kept handles data, in plain words. Every line here must stay true to
 * what the code does; change it whenever the behaviour changes.
 */
export function PrivacyPage() {
  return (
    <main className="privacy">
      <header className="privacy-head">
        <a href="/" aria-label="Back to Kept">
          <Wordmark size={22} />
        </a>
        <a className="btn btn-small" href="/">
          Back to Kept
        </a>
      </header>

      <article className="privacy-body">
        <p className="eyebrow">Privacy, in plain words</p>
        <h1>No ads. No tracking. Nothing sold.</h1>
        <p className="privacy-lead">
          Kept is a messenger for the people you choose. It makes no money from what you say, so it has no reason to
          watch you.
        </p>

        <section className="privacy-points">
          <div>
            <h2>What Kept never does</h2>
            <ul>
              <li>No ads, and no ad networks.</li>
              <li>No analytics, trackers, or third-party scripts. Even the fonts are served from this site.</li>
              <li>No phone number and no email address. A username and a password are enough.</li>
              <li>No public directory. Nobody can browse or search for who uses Kept.</li>
              <li>Your data is not sold, shared or used to train anything.</li>
            </ul>
          </div>

          <div>
            <h2>What is stored, and why</h2>
            <ul>
              <li>
                Your username and a scrambled form (Argon2) of a secret your device derives from your password. The
                password itself never leaves your device.
              </li>
              <li>Your contacts, requests, blocks and the per-contact settings you choose.</li>
              <li>
                Your profile picture, if you add one: a small square copy made from what you upload; the original is not
                kept. Only your contacts, people in your chats, and anyone you send a contact request to can see it.
                Group pictures are seen by the group.
              </li>
              <li>
                Your messages, files, voice messages, places and polls, end-to-end encrypted: locked on your device and
                opened only on the devices of the people in the chat. The server stores them locked and cannot open
                them. It does see who writes to whom and when, reactions, and the length of voice messages.
              </li>
              <li>
                Your keys: a public key, and your private key locked with your password (and a copy with each recovery
                code), so you can read your messages on a new device. Only your devices can unlock it.
              </li>
              <li>
                Messages you schedule to send later wait on the server until their time, visible only to you, then go
                out like any other message. Cancelling one deletes it.
              </li>
              <li>Unsent drafts stay on your device, never on the server, and are removed when you sign out there.</li>
              <li>
                So Kept opens without a connection, each device keeps a copy of your chat list and the latest messages
                of your recent chats, plus anything you wrote while offline. Signing out on that device removes it.
              </li>
              <li>
                For a forgotten password: a scrambled form of each of your recovery codes, which are made on your
                device. Nobody, Kept included, can turn them back into the codes.
              </li>
              <li>
                A nightly backup of the database, encrypted before it leaves the server and kept for about five weeks,
                so nothing is lost if the server fails.
              </li>
              <li>When you were last online, only if you choose to share it.</li>
              <li>For signing in: a scrambled copy of each device's session key. Sessions end after 30 days.</li>
              <li>
                For notifications: an address from your browser's push service (Google, Mozilla, Apple or Microsoft), or
                in the Android app one from Google's Firebase. Every notification is encrypted for your device alone, so
                Google and the others only see that something was sent, not who wrote or what was said. A message
                notification carries the message still sealed: your browser opens it to show it; the Android app shows
                only who wrote.
              </li>
            </ul>
          </div>

          <div>
            <h2>Who can read your messages</h2>
            <ul>
              <li>
                The people in the chat, and nobody else: messages are end-to-end encrypted, so not even whoever runs
                Kept's server can read them. Someone added to a group reads what is written after they join, not before.
              </li>
              <li>
                Moderators see a message only when someone in that chat reports it, and then only that message, as the
                reporter's device opened it.
              </li>
              <li>
                To be sure nobody is in between, compare safety numbers with the other person (chat menu, Encryption).
                Kept also warns you if someone's code changes.
              </li>
              <li>
                Search runs on your device, through the chats on it, since the server cannot read what it would search.
              </li>
            </ul>
          </div>

          <div>
            <h2>Voice and video calls</h2>
            <ul>
              <li>
                Calls go straight between the devices in them, encrypted by the browser. In a group call (up to four
                people) every device connects to every other. Sound and video are never recorded or stored, and no call
                history is kept.
              </li>
              <li>Your camera is used only while you have it on in a call, and you can turn it off at any moment.</li>
              <li>
                While a group call is going on, the people in that group can see who is in it. Nothing about it is kept
                afterwards.
              </li>
              <li>
                To find a route between you, your browser asks a STUN server for its public address. Unless this server
                runs its own, that is Google's public STUN server, which sees your IP address but nothing of the call.
              </li>
              <li>
                When no direct route exists, the call passes through this server's relay, still encrypted, so the relay
                cannot listen.
              </li>
            </ul>
          </div>

          <div>
            <h2>What you control</h2>
            <ul>
              <li>
                Online status and read receipts start off, and you decide whether to turn them on. You can also hide
                your online status from one person.
              </li>
              <li>
                Chats can let messages fade after an hour, a day, a week or a month. Faded means deleted for real.
              </li>
              <li>Deleting a message erases it for everyone, files included.</li>
              <li>Removing or blocking a contact deletes your chat with them, for both of you, files included.</li>
              <li>Export everything you can see, any time, from Profile, Account.</li>
              <li>
                Deleting your account removes every message you sent, your files, contacts, sessions and direct chats.
                It cannot be undone.
              </li>
            </ul>
          </div>

          <div>
            <h2>Logs</h2>
            <ul>
              <li>
                The web server keeps ordinary access logs (time, address, page) to spot abuse and fix problems. They
                never contain message text or sign-in keys.
              </li>
            </ul>
          </div>
        </section>
      </article>
    </main>
  );
}
