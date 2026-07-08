# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- Created a comprehensive gap analysis and migration guide for GoHighLevel API upgrade (`gap_analysis_and_plan.md`).

### Changed
- Migrated GoHighLevel Contact Form integration in the user-facing contact pages from `link.msgsndr.com` to the white-labeled sub-domain `app.payro.ec` to support modern API compatibility and avoid deprecation errors.
- Adjusted iframe height constraint (`data-height="543"`, up from `522`) to resolve layout offsets.
- Affected files:
  - `screens/08_contacto/index.html`
  - `screens_v2/08_contacto/index.html`
