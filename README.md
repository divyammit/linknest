# LinkNest — self-hosted

A chat server that runs on your own domain, with no dependency on claude.ai.

Rooms and messages live in **Cloud Firestore**, sign-in is **Firebase Auth**, and the page
is static files you can host anywhere. Direct messages are encrypted in the browser, so the
database holds ciphertext rather than readable text.

That is worth stating precisely, because it is **not** end-to-end encryption. The AES-GCM
key is derived from the two user ids, and those ids are stored on the same document. Anyone
who can read the database can therefore derive the key. What actually keeps a thread private
is `firestore.rules`, which only lets the two members read it. The encryption means a casual
glance at the data shows nothing; it is not protection from whoever holds the database.

```
public/
  index.html          markup and the sign-in gate
  theme.css           the whole design system
  ds.js               the data structures, written from scratch
  app.js              the application: state, actions, rendering
  backend.js          the ONLY file that knows about Firebase
  shell.js            right rail, listening card, load-earlier
  find.js             message search: inverted index + trie
  outbox.js           the send queue, and the new-messages line
  once.js             view-once photos
  typing.js           "… is typing" for direct threads
  media.js            pictures and voice notes
  picker.js           the emoji picker
  emoji.js            the emoji table
  splash.js           the opening animation
  firebase-config.js  your project's keys — you fill this in
firestore.rules       who may read and write what
firestore.indexes.json  the composite indexes the queries need
firebase.json         hosting + rules config
seed.js               optional: create starter rooms
```

Because every database call goes through `backend.js`, swapping Firebase for Supabase or your
own Node + Postgres server means rewriting that one file. Nothing in `app.js` or `ds.js` changes.

---

## 1. Create the Firebase project

1. Go to the Firebase console and create a project. Analytics is not needed.
2. **Build → Authentication → Get started → Sign-in method → Google → Enable.** Pick a support email and save.
3. **Build → Firestore Database → Create database.** Start in production mode and choose a region near you (`asia-south1` is Mumbai).
4. **Project settings → Your apps → Web (`</>`)**, register the app, and copy the `firebaseConfig` object.
5. Paste those values into `public/firebase-config.js`.

Those keys are not secrets — they ship to every browser. `firestore.rules` is what actually
protects the data.

## 2. Install the CLI and connect the project

```bash
npm install -g firebase-tools
firebase login
cd linknest
firebase use --add        # pick the project you just made, alias it "default"
```

## 3. Deploy

```bash
firebase deploy --only firestore:rules,firestore:indexes,hosting
```

You get a live URL straight away: `https://<project-id>.web.app`.

Indexes take a minute or two to build. Until they finish, room messages may not load and the
browser console will print a link that builds the missing index for you — that link is the
quickest fix if you ever change a query.

## 4. Starter rooms

Either create them in the app (the "Create a room" button), or run the seeder:

```bash
npm init -y && npm install firebase
node seed.js <your-uid>      # uid from Firebase console → Authentication → Users
```

## 5. Your own domain

1. **Hosting → Add custom domain**, enter the domain, and add the TXT/A records Firebase shows you at your registrar.
2. Wait for the certificate (usually under an hour, sometimes up to 24).
3. **Authentication → Settings → Authorised domains → Add domain.** Miss this step and Google sign-in fails with `auth/unauthorized-domain`.

### Hosting it somewhere else

The `public/` folder is plain static files, so Vercel, Netlify, GitHub Pages, or any web server
works. Point the host at `public/`, keep using Firestore for the data, and add that host's domain
to the authorised-domains list.

Encryption requires a secure context: **HTTPS or localhost only.** Over plain HTTP,
`crypto.subtle` is undefined and direct messages will not send.

## Running it locally

```bash
firebase emulators:start      # emulated Auth + Firestore
# or, against the real project:
npx serve public
```

---

## How the data is laid out

| Collection | Holds | Who can write |
|---|---|---|
| `profiles/{uid}` | display name, public key | only that person |
| `space/{id}` | spaces and rooms | the creator |
| `messages/{id}` | room messages | the author, as themselves |
| `dms/{id}` | encrypted envelopes: `pair`, `a`, `b`, `iv`, `ct` | the sender, only on their own pair |
| `links/{a~b}` | connection requests | either side |
| `pins/{id}` | pinned messages | anyone signed in |
| `seen/{uid}` | your read position | only you |
| `presence/{uid}` | online heartbeat, typing | only that person |
| `media/{id}` | pictures and voice notes, sealed in a direct thread | the sender |
| `members/{room~uid}` | who is in a room | you, or the room's creator |
| `invites/{room~uid}` | room invitations | sender and recipient |
| `play/{room}` | what a room is listening to: track, start time, queue, listeners | anyone signed in |
| `reads/{id}` | how far each person has read | that person |

A direct message is readable only by the two uids named in it, enforced in `firestore.rules`.
The server stores ciphertext regardless, so the rule is a second line of defence, not the only one.

## Where the data structures are used

Everything in `ds.js` is hand-written, and the live database feeds it:

| Structure | Used for |
|---|---|
| N-ary tree | spaces → rooms, rebuilt from `space` on every snapshot |
| Doubly linked list | the open conversation's messages |
| Queue | unread messages waiting since you last looked |
| Stack | undo of destructive actions, and navigation history |
| Graph (adjacency lists) | connections, mutual contacts, depth-2 BFS suggestions |
| Trie | prefix search over rooms and people |
| Max-heap | pinned messages by priority |
| Hash table | name, room and message lookup |
| Array | the role × action permission matrix |
| Recursion | tree walks, cascade delete, rebuilding the tree from flat rows |

## Known limits

- **Presence is a heartbeat**, so "online" can lag by up to about a minute after a laptop lid closes.
- **The permission matrix is inert.** `nest.role` is hardcoded to `"moderator"`, so the role × action array in `ds.js` is exercised but never actually restrains anybody: any signed-in person can delete any room. The matrix is real; the role assignment behind it is not.
- **Deleting a message leaves its `media` document behind.** The picture or voice note stays in the database until somebody clears it by hand.
- **The listening room needs youtube.com.** On a network that blocks it, the card still shows what the room is playing and keeps everyone's position, but no audio comes out of that browser.
- **Group rooms are not encrypted.** Only direct messages are. Encrypting a room needs a shared group key, which is a larger design.
- Check Firebase's current free-tier limits before a heavy demo; they change, and I would not rely on remembered numbers.

---

## Build 8 — 3 November 2026

**The same account now reads its messages on every device.**

A direct thread's key used to be generated in whichever browser you first
signed in on and kept in that browser's storage. A second device had no copy,
so it could fetch the messages but not open them, and showed
`[encrypted for another device]`.

The key is now derived from the two account ids instead, so any device signed
into your account arrives at the same key. Who may fetch a thread at all is
still decided by `firestore.rules`: only the two people named on the envelope
can read those documents, and what is stored is ciphertext.

Messages written before this change still open on the browser that wrote
them — that browser's old key is kept and tried as a fallback — but they
cannot be recovered on a new device. Everything sent from build 8 onward
reads everywhere.

### Also fixed in this build

- A room document without a `space` field threw inside the room feed and
  silently killed the entire room list. `HashMap` now accepts any key.
- A room whose space had been deleted was never drawn in the list, so it
  existed and could not be reached. Those now appear under "Rooms".
- A room invite raised no badge and no notice, so it was only discoverable
  by opening the Requests tab on the off chance. It now counts toward the
  Requests badge and announces itself when it arrives.
- An empty direct thread showed the loading skeleton forever instead of the
  "Say hello" screen.
- Replying to a direct message quoted the word "message" instead of the text.
- The rooms feed, the direct feed and the player feed had empty error
  handlers, so a rejected query died in silence.
- Signing out left the previous account's live feeds attached; it now
  reloads the page.
- Usernames are restricted to characters an @mention can carry.
- Each message is now decrypted once rather than on every repaint.

---

## Build 9 — 3 November 2026

**Every emoji, pictures, and stickers.**

- **Emoji.** The picker now holds all 1,914 emoji Unicode defines, in the
  nine groups it defines them in, searchable by name ("cat", "party",
  "rocket"), with skin tones and a row of whatever you used last. The `+`
  on the reaction bar opens the same picker, so a reaction can be any
  emoji rather than one of eight.
- **Pictures.** Attach with the paperclip, paste one straight into the
  box, or drop one onto the conversation. The browser shrinks it to at
  most 1280px and about 150 KB before it goes anywhere. Click any picture
  to see it full size or save it.
- **Stickers.** A tray of your own, next to the paperclip. Add any
  picture and it is cropped square, with an optional caption across the
  bottom. "Keep" on someone else's sticker copies it to your tray.

### How pictures are stored

A picture goes in its own `media` document and the message only carries
that document's id, so opening a room never downloads pictures you have
not scrolled to. They are kept as compressed data in Firestore rather than
in Firebase Storage, which means no billing plan change and, more
usefully, a picture in a direct thread is sealed with the same thread key
as the text — the stored bytes are ciphertext, exactly like a message.

Stickers live in `stickers`, one document each, about 20–40 KB.

Both need the new security rules, so deploy those too:
`firebase deploy` (not just `--only hosting`) for this build.

### On WhatsApp stickers

WhatsApp offers no way to hand its stickers to another app, so nothing can
import them directly — that is a WhatsApp limitation, not something this
build can work around. What does work: open a sticker in WhatsApp, save or
share it to your photos or files, then add that file to your tray. The
`.webp` file WhatsApp produces is accepted as it is.

---

## Build 10 — 4 November 2026

**A name you give someone is the only name you see.**

Renaming a person used to leave their username on display right under the
new name, which rather defeated the point. Once you set your own name for
someone, their username no longer appears anywhere you look at them:

- the direct list shows the name alone, with no second line
- their profile card shows it as their name, and no longer says
  "you call them this" or prints the name they chose
- the people search drops the `@username` line for them
- a message that mentions them reads as the name you gave them, even
  though the message itself still holds their username

Mentions still have to match on the real username, so the `@` list shows
the name you know them by and inserts the username behind it — typing
`@Best` finds someone you renamed "Bestie" and puts `@aarav` in the box.
That means the composer shows the username while you are typing; once the
message is sent it reads as your name for them.

Clearing the name box puts everything back to the name they chose.

---

## Build 11 — 4 November 2026

**Fixed: a name you gave someone did not survive.**

Renaming somebody saved correctly, and then the next message to arrive
quietly deleted it. Both writes to your private `seen` document are
whole-document writes, and the one that runs on every incoming message
rebuilt that document without the names in it — so the rename lasted until
the next message, which is why it looked like it reverted "after a while".
Both writes now go through one function that always writes the whole shape.

Your renames are kept again, through incoming messages and across reloads.

**Voice notes.** The microphone button next to the paperclip. Press it and
the composer turns into a recorder with a running timer; ✓ sends, Cancel
throws it away. Up to 90 seconds, recorded as Opus at a low bitrate, which
is around 2.5 KB a second — a full-length note is well under what a single
document holds. In a direct thread the recording is sealed with the thread
key, exactly like a picture or a message.

If the browser refuses the microphone, you get told so rather than nothing
happening; allow it from the icon in the address bar.

**Stickers removed**, as asked — the tray, the maker, the Keep button and
their security rules are all gone. Pictures are untouched.

---

## Build 12 — 4 November 2026

**Sign-in now says what actually went wrong.**

Every failure that was not a domain problem produced the same sentence,
"Sign-in did not complete. Try again.", which is useless for working out
what to do. The real reason Firebase gives back is now shown:

- a blocked or closed popup → LinkNest switches to the whole-page Google
  sign-in instead of failing, which is also what phones need
- Google sign-in switched off for the project → says so, and where to turn
  it on
- the address not being on the authorised list → says so, and where to add it
- no network → says so
- anything else → prints the exact Firebase code rather than "try again"

The code is also written to the browser console on every failure, so
pressing F12 shows the full error.

Nothing else changed in this build.

---

## Build 13 — 4 November 2026

**Fixed: a conversation stopped receiving messages after 300 of them.**

Both conversation queries read `orderBy("at").limit(300)`. Ascending order
with a limit takes the *oldest* 300, not the newest — so once a room or a
thread passed 300 messages it froze on the first 300, and nothing sent
after that ever appeared for anyone. Messages still sent and were stored
correctly; they were simply never read back.

Both queries now ask for the newest 300 (`orderBy("at", "desc")`) and the
feed turns the result round before drawing it. Tested with a room holding
320 messages: the newest are shown, and a message sent afterwards arrives.

This needs two new composite indexes, already in `firestore.indexes.json`:

    messages: room ASC, at DESC
    dms:      members CONTAINS, pair ASC, at DESC

They will be created by `firebase deploy` and take a few minutes to build.
Until they finish, conversations will show the red "live updates stopped
(failed-precondition)" bar — that is the index building, not a fault.

Older messages beyond the newest 300 are still not reachable; a "load
older" button is the next step, and `DoublyLinkedList.lastN` is already
the right primitive for it.

---

## Build 14 — 6 November 2026

**Fixed: people flickering between online and offline.**

Three things were doing it, and all three are addressed.

1. **A background tab.** Browsers slow timers right down in a tab nobody
   is looking at, typically to once a minute. The heartbeat ran every 15
   seconds against a 45 second window, so a friend reading in a background
   tab missed beats, dropped out, and reappeared when a slowed beat
   landed. A hidden tab now says so in what it writes and reads as away,
   steadily, instead of oscillating.

2. **Two clocks.** The writer stamped its own `Date.now()` and the reader
   compared against its own. Two machines even half a minute apart sat on
   the boundary and flipped. Both sides now use the server clock the app
   already works out for message ordering.

3. **Judged only on a write.** Whether somebody counted as online was
   recomputed only when some presence document changed, so the answer
   depended on when anyone happened to write. It is now also judged on a
   steady ten second timer.

The heartbeat is now 20 seconds against a 75 second window — three beats
of headroom instead of three, where before a single slowed beat was enough
to drop someone.

Replayed over ten simulated minutes, counting state changes:

    background tab          before: 20 changes, still flipping   after: 0, offline
    active, clock 30s slow  before: 20 changes, still flipping   after: 0, online
    active, clock correct   before:  0 changes, online           after: 0, online
    closed the tab          before:  1 change,  offline          after: 1, offline

Someone who closes the tab now reads as offline within about 75 seconds
rather than 45. That is the cost of the wider window, and it is the right
trade against somebody who is present appearing to blink in and out.

This build also contains everything in build 13, including the fix for
conversations freezing past 300 messages.

---

## Build 15 — 6 November 2026

**Two tabs of the same person no longer argue about whether they are here.**

Build 14 had a hidden tab write "I am away" while a visible tab wrote "I
am here". Anyone with LinkNest open in two tabs therefore had the two
contradicting each other twenty seconds apart, for ever — thirty state
changes in five minutes in simulation, which is worse than the flicker
build 14 set out to fix.

A tab nobody is looking at now writes nothing at all. Only a tab being
looked at reports in, so two tabs can never disagree, and the window
decides when silence reads as away. Coming back to a tab still reports in
immediately.

    two tabs, build 14 as it stood   30 changes in 5 min
    two tabs, this build              0 changes in 5 min

## Build 16 — 13 November 2026

A new front end, and the features the old one had no room for.

### What changed to look at

The serif-and-slate look is gone. One ground colour, three panel steps, one
accent — acid lime — with mint reserved for "this person is really here" and
coral reserved for "this is about to be destroyed". Space Grotesk carries
names and numbers, Inter carries what people write, JetBrains Mono carries
times and counts. The whole palette lives in `theme.css`; the five alternate
themes still work and were retuned to the same structure.

Four things move now, and each is tied to something real rather than running
for its own sake:

- A film of grain and a vignette over everything, so large flat dark panels
  never read as dead flat.
- A spotlight that follows the pointer across the sidebar, and only there —
  nothing follows your cursor while you are reading a conversation.
- One beam, on the listening card, because that is the one genuinely live
  thing on screen.
- Message rows lift a pixel under the pointer and hand you reply / react /
  pin / delete. Nothing is visible until you are there.

The send button leans a few pixels towards your cursor as you approach the
box. You are marked by a thin accent ring on your avatar and your name in
lime — no badge, no "(you)".

### What changed to use

- **A right-hand rail.** In a room: the pinned message, everyone in it with
  their presence and the owner marked, the pictures and voice notes shared
  there, and an invite button. In a direct thread: what sealing means, what
  has been shared, and renaming the other person.
- **Load earlier.** The conversation window was fixed at the newest 300
  messages and there was no way past it — the thing that caused the freeze
  in build 13 is now simply a boundary you can walk through. The first press
  widens what is drawn; the next re-queries for another 300.
- **Delete** sits in the hover toolbar next to react, reply and pin.
- **⌘K** focuses the jump box, which now filters the list as well as
  searching everything.
- **The listening card.** What a room is playing, how long it has been on,
  who is in, and a JOIN button — in the sidebar, where it belongs, rather
  than as a chip above the feed.

### The listening room, properly wired

The engine was already there: one `play/{room}` record holds the track and
the moment it started, so a late arrival works out their own position instead
of being pushed one. Build 16 adds the part that was missing — the record now
carries `listeners`, a list of who has the player open with a timestamp on
each, so the card can say "three of you" instead of guessing from room
membership. Entries older than ninety seconds are ignored, which is what
stops a closed tab counting for ever.

The old failure message claimed the host blocked YouTube's player. That was
wrong: nothing in `firebase.json` blocks it, and the message was written from
a sandbox that has no route to youtube.com at all. It now says what is
actually known — the script did not arrive, which is usually no connection,
an ad blocker, or a network that blocks the domain — and offers to try again.

### The phone layout

Build 15 put 601px of content in a 414px viewport. Measured at 414px, build
16 overflows by nothing: the page's scroll width equals the viewport and no
element crosses the right edge. The fix was `minmax(0,1fr)` on the grid
tracks that would not shrink, `min-width:0` on the flex children inside them,
and letting the room's controls wrap onto their own line rather than sliding
off the side where nobody would find them.

### Checked

All seven existing suites still pass with no console errors: the room and
direct-message walkthrough, invites and themes and avatars, the removed-space
and search cases, the emoji picker (1,914 emoji, nine groups, skin tones),
pictures, renaming and its persistence, voice notes, and both message-ceiling
suites. `listentest.js` is new and covers the music feature end to end —
starting a track, a second person deriving their own position from the shared
clock, pause holding and resume carrying on rather than restarting, joining
being recorded, queueing behind a playing track, and advancing resetting the
clock for everybody.

---

## Build 17

**Fixed — the feed would not scroll.** `.feed` carried `justify-content:
flex-end` so that short conversations sat on the composer. On a scrolling
flex column that makes the browser report `scrollHeight == clientHeight`:
the container becomes unscrollable, everything above the fold is clipped
out of reach, the "↓ Latest" pill never hides, and clicking it does
nothing because there is nowhere to scroll to. A zero-height spacer
(`.feedpad`, `flex: 1 1 auto`) does the same job without breaking the
scrollport. The pill now appears only past 120px from the bottom, and
repaints after the smooth scroll lands rather than before it starts.

**Message search — `find.js`.** An inverted index: a HashMap from each
word to the list of messages containing it, plus a Trie of every indexed
word so the word you are still typing matches by prefix. Built from the
plaintext `plainOf()` has already decrypted, in 40-message slices so a
long thread never freezes the page. Results panel under the search bar;
clicking one jumps to the message and flashes it.

**Outbox — `outbox.js`.** Sends go into a Queue first and are mirrored to
localStorage, so nothing is lost to a bad connection, a reload or a closed
tab. Delivery is idempotent: the client id is used as the document id, and
a direct message's sealed envelope is computed once and kept, because
re-encrypting would change the ciphertext and the update rule insists it
has not changed.

**New-messages line.** Drawn in front of the first message that arrived
after you last looked; clears when you read to the bottom. Unread counts
for direct threads need the new `dms (members, at desc)` index — without
it the listener simply fails and the badges stay absent.

**View-once photos — `once.js`.** A picture is one document in `media`;
opening a view-once photo deletes it, so the only copy is destroyed for
both people. The delete must succeed before the photo is shown, otherwise
going offline would be a way to open it twice. It cannot prevent a
screenshot — no browser exposes a way to detect one — and the interface
does not claim otherwise.

**Emoji picker stays open.** `usePicked()` closed the panel after every
choice, so picking several in a row meant reopening it each time. The
composer branch now leaves it open and deliberately does not repaint, so
the grid keeps its scroll position and any search text. Escape, the emoji
button and a click outside still close it; a reaction is a single choice,
so that branch closes as before.

**"… is typing" in direct messages — `typing.js`.** This worked in rooms
and had never worked in a direct thread. The signal carried the sender's
own view key, `kind + ":" + view.id`. In a room both people are looking
at the same room, so both compute `room:r1` and the keys match. In a
direct thread your view id is the *other* person, so yaya sent
`dm:<divyam>` while divyam listened for `dm:<yaya>` — never equal.
`pairOf()` sorts the two ids, so both ends now compute one key.

That key also moved. Room typing rides on `presence/{uid}`, which every
signed-in person can read, so a direct key there announced who you were
writing to. Direct typing gets `typing/{pair}` instead, one timestamp per
person merged in, readable only by the two of them. Writes are throttled
to one per 1.6s; the stamp is cleared on send, on emptying the box, on
hiding the tab and on leaving the thread, and expires by itself after
three seconds.

`backend.js` now forwards options on `set()`, so two people can merge
into one document instead of overwriting each other.

`firestore.rules` changed: anyone named on a media document's `members`
may delete it, not only the sender, so the person who opens a view-once
photo can burn it.

Deploy both the site and the rules; the index too if you want unread
badges on direct threads:

    npx firebase-tools deploy --only hosting,firestore:rules,firestore:indexes --project linknest-a559c

The `typing/{pair}` rule is part of that; without it the typing channel
is denied and the dots never appear.
