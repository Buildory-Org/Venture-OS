# Make and attach practice samples

For a venture that opens with a sample of the work (Edithood: a short practice reel cut from a creator's own public video). Dealflow
decides who gets one; the engine chat makes it; the owner judges it; a person approves it for sending. The full rules are in Venture OS
`docs/sales-samples.md`.

## Take the next creator

1. `wanted_samples` (the venture). It lists, best first, the creators that want a sample: approved for contact, reachable now, at least
   2 videos in the last 30 days, no sample yet. `mayStartNow` is what's left of the week's number. When it is 0, stop and say so: the
   owner raises "Samples per week" in Sales settings if he wants more.
2. `start_sample` for the first wanted creator, so no other chat takes it. The video defaults to their newest; name another one if you
   will cut from it. A refusal says why (another chat has it, it was dropped, the week is full): take the next one or stop.

## Make it, reporting each step

3. **Footage check** (step `footage_check`). On the engine side: `machine.py adopt` the lead, then `machine.py footage <slug>` (resolution,
   storyboard sheets, transcript). Fails (under 1080p, a call grid or slides, burned-in captions, no clip that stands alone): `drop_sample`
   with the reason in one line. Passes: `sample_progress` with step `footage_ok_wait` and a note naming the clip (times and first words),
   then ask the owner for his OK in this chat.
4. **His OK** (only his words count): `sample_progress` step `building`. Build with the **reel-gate** skill: his storyboard Make or No and
   his 10-second Go or Change. A "No": `drop_sample` ("The owner said No at the storyboard"). Put the gate it waits at in the note.
5. **Finished**: `sample_progress` step `sendable_wait`. "Fix": back to `building` (two versions at most). Never record a Sendable he
   didn't say.

## Attach it

6. Only a reel he marked **Sendable** is attached. Upload the voice-only send copy to Google Drive, shared as **Anyone with the link**
   (`machine.py link <slug>` does both).
7. `attach_sample` with the lead, the Drive link, the `video` it was cut from, the `version`, and a one-line `note` for the person
   approving it: the moment it was cut from and the style. This also closes the job. Never put the link anywhere else (not in a draft's
   text, not in `update_lead`'s next action).
8. Read what the app says about the link. "Opens for anyone" is right. "Asks for a sign-in" or "not found" means the Drive sharing is
   wrong: fix it (`rclone link` on that file) and attach it again.
9. Tell the person it waits for their OK in **Samples** (or on the lead). Approving is theirs, never yours. Putting a dropped creator back
   on the list is theirs too.

## Messages

10. First messages and follow-ups never carry the link, and need no `[REEL LINK]` placeholder: they name the moment the reel was cut from.
    When the creator says yes, the reply may carry the approved link once, on its own line. That is the only link a message may carry.
