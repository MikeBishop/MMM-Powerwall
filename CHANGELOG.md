# Changelog

Notable changes to this module are listed here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2026-12

### Changed

- Decide whether a car is at home, or still near a named place, by actual
  distance; `homeRadius` is in meters.
- Size named places by what is nearby, using Census township bounds where
  available.
- Talk to the Powerwall using Node's built-in `https` module instead of `axios`.
- Draw graphs with Chart.js 4. Run `npm install` after updating.

### Fixed

- Avoid an unhandled promise rejection when one Powerwall request fails while an
  earlier one is still pending.
- Share local Powerwall data between module instances instead of requesting it
  again for each one.

## 2026-11

### Added

- Time-of-use periods on the PowerLine graph, with colors set by CSS classes.

## 2026-10

### Added

- Support for both Fleet API and Owner API tokens, detected automatically. Fleet
  API tokens need `clientID` in the configuration.

### Changed

- Refresh Tesla tokens from Node; Python is no longer needed.
- Make fewer redundant Tesla API calls, and never wake the car when Teslamate is
  configured.
- Update vehicle images for current models, colors, and wheels.

### Fixed

- Time out Tesla API calls and token refreshes that hang.
- Stop logging Tesla API tokens at startup.
