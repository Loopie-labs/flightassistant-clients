# Contributing to FlightAssistant Clients

Thank you for contributing to FlightAssistant!

## Developer Certificate of Origin (DCO)

All contributions require a `Signed-off-by` line in every commit certifying that you have the right to submit the work under the Apache-2.0 license (use `git commit -s`):

```text
Signed-off-by: Your Name <you@example.com>
```

By adding `Signed-off-by`, you agree to the [Developer Certificate of Origin](https://developercertificate.org/).

## Running Tests

```bash
npm --prefix cli ci && npm --prefix cli test
npm --prefix mcp-server ci && npm --prefix mcp-server test
```

## License

Contributions are licensed under the [Apache License, Version 2.0](./LICENSE).

## Trademark Notice

"FlightAssistant", the `@flightassistant` npm scope, and "Loopie Labs" are trademarks of Loopie Labs. The Apache-2.0 license grants rights to the code in this repository, not trademark rights to use the FlightAssistant name or branding for third-party forks or hosted services.
