# Agent Platform — GSoC 2027 prototype submissions

This branch is for independent applicant submissions only. The project source code is on the [default development branch](https://github.com/everhush/AgentPlatform); it is intentionally not copied here.

## Submit your prototype

1. Fork the repository and start from `prototype-gsoc-2027`.
2. Create `PROTOTYPE/<your GitHub username>/` using your actual GitHub login (without brackets). The `PROTOTYPE/[username]/.gitkeep` file is only an example; leave it and all other submissions untouched.
3. Put your implementation, README, reproducible setup and test instructions, showcase video link and live demo URL (where applicable) inside your own directory. Keep secrets and private data out of the submission; respect applicable licenses and attribution.
4. Open a pull request targeting `prototype-gsoc-2027`, not the default branch. Submit one consolidated prototype demonstrating as much of the prescribed assessment as feasible, rather than separate prototypes for individual features. Start its PR title with `[PROTOTYPE]` (e.g. `[PROTOTYPE] your-github-username`). Do not change shared files, another contributor's directory or repository-level configuration.

Read the [official rules](https://discord.com/channels/1576086775686893618/1576086775686893620) and [project-specific evaluation](https://discord.com/channels/1576086775686893618/1576595626890760263).

### WhatsApp demonstration

If you cannot obtain access to the official WhatsApp Business API with your own free or test credentials, you may demonstrate the WhatsApp integration with an emulator compatible with the official API for the features shown.

- Configure the emulator credentials through the same tenant-managed bot connection workflow used for live WhatsApp and other messaging platforms. Use demo credentials scoped to the tenant, bot and connection.
- Demonstrate inbound webhooks and outbound replies through the registered WhatsApp adapter and shared EVE Chat SDK gateway. Match the official API's authentication, webhook verification, request and response formats and error behavior for the demonstrated features.
- A tenant with valid official credentials must be able to configure a live WhatsApp connection when creating or configuring a bot, complete the required Meta account and webhook setup, and send and receive messages without changing application code. Keep live credentials separate from the emulator.
- Label the demonstration as emulated in your submission README and showcase video. Include reproducible setup and test instructions for the emulator and instructions for configuring the official service.

This branch does not contain project CI workflows. A submission merge is not an evaluation pass or a selection decision.
