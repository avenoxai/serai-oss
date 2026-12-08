# Changelog

All notable changes to nova are recorded here. The newest release heading is
added at the top, immediately under this title, by `scripts/add-changelog.mjs`.

## nova-5.6.3 - prior release

- Fixed a crash in the `tiny-emitter` shim when no listeners were registered.
- Bumped `ms` to 2.1.3 for the leap-second rounding fix.
- Tightened the `left-pad` polyfill bounds check.

## nova-5.6.2 - earlier release

- Initial public cut of the nova package.
- Established the lock / bump / changelog / finalize release ritual.
