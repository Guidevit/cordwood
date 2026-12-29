# cordwood

Every app built on Next.js and Firebase rewrites the same parts: sign-in, billing, e-mail. cordwood keeps each of them as one npm package, so a new project installs it and writes only what is its own.

Cordwood is firewood cut to length and stacked, ready for the fire.

## Packages

| Package | What it does | Runtime dependencies |
|---|---|---|
| [`@cordwood/email`](packages/email) | Sends one e-mail through SendGrid's v3 Mail Send and reads its signed event webhook. | none |
| [`@cordwood/firebase`](packages/firebase) | Gives the server one firebase-admin app, the document each tenant's data lives under, and a command that merges the indexes your packages need. | `firebase-admin` (peer) |
| [`@cordwood/auth`](packages/auth) | Session cookies, roles the app defines, and tenant members: admit, change a role, remove. | `@cordwood/firebase`, `firebase-admin` (peer) |
| [`@cordwood/analytics`](packages/analytics) | A product-event log that holds ids only and counts a repeat once, with DAU, WAU, MAU and stickiness. | `firebase-admin` (peer) |
| [`@cordwood/surveys`](packages/surveys) | In-app NPS, CSAT and CES: when each is due, answers stored without a name, and the three scores. | `@cordwood/firebase`, `firebase-admin` (peer) |
| [`@cordwood/changelog`](packages/changelog) | Release notes: who has read the newest one, who asked for them by e-mail, and one message per person per release. | `@cordwood/firebase`, `firebase-admin` (peer) |
| [`@cordwood/experiments`](packages/experiments) | A/B tests: a stable arm per visitor, exposures and conversions counted once, and each arm compared with the control. | `firebase-admin` (peer) |
| [`@cordwood/tour`](packages/tour) | Guided tours: which each person has seen, and a headless controller that opens and walks the steps. | `@cordwood/firebase`, `firebase-admin` (peer), `react` (optional peer) |
| [`@cordwood/billing`](packages/billing) | Stripe subscriptions per tenant: Checkout, the customer portal, a verified webhook and the subscription mirrored in Firestore. | `@cordwood/firebase`, `firebase-admin` and `stripe` (peers) |
| [`@cordwood/nfse`](packages/nfse) | Issues the national NFS-e (Padrão Nacional) for each payment with your own A1 certificate, with no broker: emit once per invoice, cancel, the DANFSe PDF and pending retries. | `open-nfse`, `firebase-admin` (optional peer) |

Each is on npm, under the `@cordwood` scope.

## Components

The packages draw nothing. For the screens they leave to you, [`registry/`](registry) holds six React components that install the shadcn/ui way, as source copied into your app: the tour's card, the survey question, the release notes dialog, the unsubscribe page, the subscription card and the members table.

```bash
npx shadcn add @cordwood/tour-card
```

They use your app's own `Button`, `Dialog` and colours, and every word they show comes in through a `labels` prop. [Set the registry up](registry/README.md#install) once per app.

## Start a new app with one prompt

Open Claude Code in an empty folder and paste this. There is nothing to fill in.

```text
Set up a new app on cordwood in this folder.

1. Get the cordwood skills. Clone https://github.com/Guidevit/cordwood into
   ~/.cordwood/repo, or run `git pull --ff-only` there if it already exists.
2. Install the plugin for later sessions: run
   `claude plugin marketplace add Guidevit/cordwood` and then
   `claude plugin install cordwood@cordwood`. If either fails, tell me in one
   line and carry on.
3. Read ~/.cordwood/repo/plugin/skills/new-app/SKILL.md and follow it from
   step 1 to step 8, without skipping the walk in step 6. Where it names
   another skill or a reference file, read it from
   ~/.cordwood/repo/plugin/skills/.
4. When a package or a skill turns out to be wrong or missing something,
   follow ~/.cordwood/repo/plugin/skills/improve/SKILL.md.

Do not ask me what the product is before the base runs, and do not ask me to
confirm the stack or the pages. Name the app after this folder. Leave the app
running, tell me the address, and then ask me what I want to build.
```

Claude builds the base, runs it on the Firebase emulators, walks sign-up and invites in the browser, pushes the code to a new private GitHub repository, and then asks what you want to build. The screens come in the language you write to Claude in, so add a line to the prompt in your own language if that is not English. You need Node 22, pnpm and Java 21 on the machine. No cloud account or key is needed to start.

## Claude Code skill

The repository is also a Claude Code plugin with five skills. Install it once:

```
/plugin install cordwood --marketplace Guidevit/cordwood
```

**`new-app`** starts a product from an empty folder. With the plugin installed, run it there, with or without an idea after it:

```
/cordwood:new-app
```

Claude scaffolds a Next.js app, wires the 9 packages and 6 components, and runs it on the Firebase emulators, with no cloud account or key. It walks sign-up, invites and sign-out in the browser before it says the base works. It makes the first commit and, when the folder has no GitHub repository, creates a private one and pushes to it.

The new project also gets a small rule harness in `.claude/`: hooks that hold functions to 100 lines and a complexity of 15, ask for a test beside every server module, refuse a commit that carries a secret, and make Claude ask before a command that deletes work or reaches a real Firebase project. Then it asks for your idea, if you have not given it, and has you confirm the data model for the first feature.

**`landing`** builds the public page for an app that already runs: one page with one action, the sign-up the app has. Every number on it comes from a facts file with its source, and a number still missing shows as a marked slot. The page stays unpublished until you turn on `LANDING` and every slot is filled. Visits and sign-ups are counted on the server with `@cordwood/experiments`, with no third-party tag.

```
/cordwood:landing
```

**`cordwood`** is for an app that already exists. It loads on a request such as "add Stripe subscriptions" or "invite members by e-mail", and sends Claude to install the package and read its README before writing code.

**`go-live`** takes an app from the emulators to the internet, on a request such as "put it in production" or "what is missing to launch". It creates the real Firebase project, deploys the rules and the app, and names every secret, asking before each command that changes a cloud account. The parts that are yours, such as turning on billing, verifying the Stripe account and adding DNS records, it opens and points at. It ends with a walk on the live address.

**`improve`** runs when Claude meets a bug in a package, something missing that any app would need, or a wrong instruction in a skill. It fixes the cause in this repository with a test and opens a pull request, from a branch here with write access and from a fork without it. It never pushes to `main` and never merges: you read the change, and merging the release is what puts it on npm.

To use the skills without the plugin, copy the folders in [`plugin/skills`](plugin/skills) into your project's `.claude/skills/`.

## What every package assumes

A package knows nothing about the app that installs it. It has no product name, no business rule and no text a user reads. Two conventions hold across all of them.

**The browser never opens Firestore.** Reads and writes go through the server with firebase-admin, and the client rules deny everything.

**A tenant's data lives under `tenants/{tenantId}`.** The id comes from a verified session. A request's body or query never names it.

A package also reads no environment variable. The app passes each key in, which keeps every secret's source in one place: your code.

## Work on it

You need Node 22 or later, pnpm 10 and Java 21 or later. The Firebase emulators run on Java.

```bash
pnpm install
pnpm build
pnpm test        # 604 tests, inside the Auth and Firestore emulators
pnpm test:unit   # the 406 that need no emulator, in about a second
pnpm test:stripe # billing against a real Stripe sandbox, see below
pnpm typecheck
```

`pnpm test:stripe` needs a file named `.env` at the root with `STRIPE_SECRET_KEY` set to a test-mode key of a sandbox you can fill with test objects. Git ignores that file. The suite refuses a live key.

### Sending a change

`main` takes no direct push. Open a pull request, and merge it once the `check` job passes:

```bash
git switch -c fix/short-name
git push -u origin HEAD
gh pr create
gh pr checks --watch
gh pr merge --squash --delete-branch
```

A change to a package also needs a changeset (`pnpm changeset`). After the merge, the release workflow opens a "Version Packages" pull request, and merging that one publishes to npm. GitHub holds the check on that pull request until the owner presses "Approve and run", because a bot opened it.

Build before the first type-check: a package reads the types of the packages it depends on from their `dist`.

A change to a package ships with a changeset. Run `pnpm changeset`, pick the package and the bump, and commit the file it writes.

## License

MIT. Open an issue before a large pull request, so the package's boundary is agreed first.
