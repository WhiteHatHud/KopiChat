# Demo Active Ageing Centres and senior call schedules

## Run the local preview

```sh
npm ci
npm run preview:local -- 5196
```

Open `http://127.0.0.1:5196/staff`. No Google Cloud or Firebase credentials are required. The preview runs an in-memory API (`scripts/local-preview.mjs` backed by `services/api/src/demo.ts`), fictional Singapore Active Ageing Centre (AAC) identities, and no outbound telephony or notification workers. Restarting the command resets all local edits. The **View as** switcher exists only in this local harness; deployed environments use Firebase Authentication.

Pass `--demo` (`npm run preview:local -- 5196 --demo`) to preview sandbox/demo mode on **Toa Payoh Active Ageing Centre**, which enables registered `+65` test phones (`+65 •••• 0001`, `+65 •••• 0002`) and masks phone numbers across API responses (`ADR 0005`).

| Active Ageing Centre | Core staff team | Enrolled seniors |
| --- | --- | --- |
| Toa Payoh Active Ageing Centre | Wei Ling Tan (owner), Faizal Rahman (admin), Priya Nair, Marcus Lim | 5 |
| Tampines Silver Care AAC | Nurul Huda (owner), Darren Koh (admin), Meera Subramaniam, Cheryl Ng | 5 |
| Tiong Bahru Community Care AAC | Jian Hao Lee (owner), Aishah Salleh (admin), Kavitha Menon, Rachel Chua | 5 |

Each demo AAC has an owner, an admin, and two care staff members. Each AAC has five fictional seniors with assigned staff, distinct daily call times in Singapore Time (`Asia/Singapore`), seven days of completed sample calls, and a realistic mix of triage cases and healthy check-ins:

- **Senior 1** (e.g. **Mdm Lim Siew Lan** at Toa Payoh AAC, **Mdm Wong Mei Ling** at Tampines, **Mdm Teo Sok Hoon** at Tiong Bahru): **I2** urgent nutrition/meals case (very little to eat for two days).
- **Senior 2** (e.g. **Mr Rajendran Pillai**, **Mr Ismail Yusof**, **Mr Heng Kwee Chuan**): **I3** action speech & cognitive baseline case (noticeably slower answers in recent calls).
- **Senior 3** (e.g. **Mdm Siti Aminah**, **Mdm Kavitha Devi**, **Mdm Halimah Ahmad**): **I5** body pain & aches case (persistent 3-day right knee ache with `connect_doctor` guidance at Toa Payoh AAC; mild lower back stiffness with `gentle_exercises` watch guidance at the other two AACs).
- **Senior 4** (e.g. **Mr Tan Boon Huat**, **Mr Chia Teck Seng**, **Mr Muthu Krishnan**): healthy baseline (no open triage case).
- **Senior 5** (e.g. **Mdm Ong Ah Moi**, **Mdm Goh Bee Choo**, **Mdm Yeo Swee Eng**): healthy check-ins, daily calls paused while staying with family.

The local preview starts signed in as **Wei Ling Tan**, who owns **Toa Payoh Active Ageing Centre** and also holds admin access to **Tampines Silver Care AAC** and **Tiong Bahru Community Care AAC**. Use the organisation selector in the header to switch between the three AACs. **Team** lists that AAC's staff. Use the **View as** control at the top to switch to any of the twelve fictional staff members; regular members belong only to their own AAC, while Wei Ling Tan appears as an additional admin in the partner centres.

## Try the daily call schedule

1. Signed in as **Wei Ling Tan**, select **Toa Payoh Active Ageing Centre**, then open **Residents**.
2. Choose **Change call time** on **Mdm Lim Siew Lan** (`Auntie Siew Lan`). In **Daily call schedule**, change `08:30` to `09:45` and select **Save call time**. The panel shows the senior's time zone (`Asia/Singapore`, Singapore Time).
3. Reload the page and return to **Residents**. **Mdm Lim Siew Lan** should show `09:45`, while **Mr Rajendran Pillai** (`Uncle Raj`) remains at `10:00`. The schedule is persisted through the same API routes used in production.
4. Choose **Priya Nair** in **View as**. Priya can edit **Mdm Siti Aminah**'s (`Makcik Siti`) schedule because Mdm Siti Aminah is assigned to her. **Mdm Lim Siew Lan**'s schedule is visible but read-only to Priya. Admins and owners can edit any senior in their AAC.
5. On **Add resident** and **Edit details**, the daily call time also uses the time picker.

For real seniors, the telephony scheduler (`enqueueDueCheckIns` in `services/telephony/src/calls.ts`) checks each senior's saved call time and `Asia/Singapore` (or configured IANA) time zone every minute. Schedule edits apply to future days only; already queued or in-progress calls are not cancelled. Changing a call time does not resume paused calls, bypass PDPA first-use consent, or trigger an immediate call. Synthetic demo seniors are excluded from scheduling and dialling and have no dialable `+65` phone numbers.

## Seed the fictional AACs into a hosted demo

Seeding demo AACs is a separate operator action; deploying the web app does not write demo records. First preview the generated dataset locally without Google Cloud access:

```sh
npm run demo:companies
```

An operator with Firebase Auth and Firestore access can then seed a hosted project:

```sh
gcloud auth application-default login
npm run demo:companies -- --project YOUR_PROJECT_ID --viewer-email YOUR_VERIFIED_EMAIL --apply
```

Target the exact Google Cloud project that hosts `kopichat-api` and Firestore. The viewer account must already be an enabled, email-verified Firebase user in that project. The script adds admin memberships for that viewer across all three demo AACs without modifying any existing organisations or memberships. Afterward, reload **KopiChat** and select a demo AAC from the header switcher.

The script creates only missing documents using deterministic IDs (`demo-aac-toapayoh`, `demo-aac-tampines`, `demo-aac-tiongbahru`) and the `demoSeed: kopichat-aac-v1` marker (`DEMO_SEED` in `services/api/src/demo.ts`). Re-running it preserves manual edits such as adjusted call times or staff roles. A collision with an existing document lacking that marker aborts the transaction cleanly, and the script never deletes data.

Because seeded call timestamps are fixed at seed time, a week later the triage queue will show week-old calls. Before a live walkthrough, shift the sample history forward to today:

```sh
npm run build -w @kopichat/api
node infra/refresh-demo-calls.mjs YOUR_PROJECT_ID           # preview
node infra/refresh-demo-calls.mjs YOUR_PROJECT_ID --apply
```

This rewrites the seven calls of every demo senior carrying the `kopichat-aac-v1` marker (matched by name, so copies in other organisations refresh too) and anchors their sample cases to the latest call while leaving senior profiles, call schedules, and case statuses untouched.

Hosted demo AACs deliberately remain unverified (`ADR 0004`), all seniors are marked `synthetic: true`, phone numbers are empty, and fictional staff use `.example.invalid` email addresses. Call histories are pre-analysed imports with no Cloud Storage recording URLs, no pending analysis tasks, and no queued notifications. The script creates no Firebase Auth accounts and sends no invitations, emails, SMS, or phone calls. Fictional staff appear as directory entries; the local **View as** control is not available in hosted deployments.
