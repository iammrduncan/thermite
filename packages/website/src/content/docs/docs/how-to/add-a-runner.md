---
title: Add a runner
---

Connect a Linux machine or an Apple silicon Mac to your existing Control. You can skip this step for the first CPU campaign.

## Get a join command

In Control, open **Compute → Add machine**. For a direct connection, choose the target platform, enter a machine label and select **Mint join token**. Choose **Copy join command**. The token works once and expires after 15 minutes by default.

If P2P pairing is enabled, you can use **Copy command** in Easy mode. That command contains a pairing token with the `--pair` option. Keep either command private.

## Run it on the new machine

Paste the command from Control into a terminal on the machine you want to add. A direct join looks like this. The address and token below are examples.

```sh
curl -fsSL https://usethermite.com/join.sh | sh -s -- https://control.example.com --token thm_join_example
```

Use the command Control generated for your platform. On Linux it can include `sudo`. Check the target and proposed changes, confirm the plan and follow any service activation instructions the script prints.

## Confirm readiness

In **Compute**, find the new machine and check that it is online with the CPU or GPU you expect. If the token expired, create a new one and copy the new command.

**Next** · [Your first campaign](/docs/tutorials/first-run/)
