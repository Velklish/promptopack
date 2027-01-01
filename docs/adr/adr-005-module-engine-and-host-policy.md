# ADR-005: Resolve modules with an explicit host policy

**Status:** Accepted
**Date:** 2027-01-01

## Context

Bundle consumers and project installers need to agree on which files a module supplies. A project may pin an older release than its workspace. An external skill branch can move independently of the module tag. Resolving each input again during installation would change the reviewed result.

## Decision

Use `resolveModuleBundle` for source selection and `installProject` for checkout delivery. `ModuleHostPolicy` supplies allowed origins, Git authentication, a mandatory base name, declaration headings and extra manifest and workspace keys. The defaults use the English `Required modules` table and require no particular base name or host. The host owns extension discovery and supplies validators to `validateModuleSections`.

Read version 3 module manifests and legacy manifests with base contract `1` or `2`. Only version 3 can declare a base. Extension sections must be named in `declaredExtensions`. Standalone validation has no base selection. Without a snapshot it can recognize explicitly named external skills, but reports their sources as `external-unverified`.

Read the workspace catalog from `.agents/workspace.json` and append distinct personal entries from `modules.local.json`. Overrides take precedence over recommendations and defaults. Guard changes with a revision of both inputs. An explicit project table, even an empty one, overrides signal matching.

Address a snapshot by repository URL without the `.git` suffix, physical profile and commit. Publish a checked Git tree by renaming a sibling staging directory under an exclusive writer lock. Check the physical tree against Git objects on reuse. A sparse base and a full module can coexist at the same commit.

Separate snapshot integrity from content selection. A repository can contain symbolic links unrelated to the requested skills. Verify the raw target of each tracked link against its Git blob without following it. Only regular files can supply selected content. Restrict write permissions during staging so the caller's creation mask cannot make a new checkout unsafe.

Record canonical URLs with `.git` in the source lock. Store the root subtree as an empty string. Omitting `skills` selects all skills in that subtree; an empty list selects none. During replay, check the remote module tag separately from fetching the locked commits. Only explicit offline replay skips the remote check. Local overrides cannot produce pins for the affected modules.

## Consequences

One delivery journal covers native files, source links, their ownership manifest and Git exclusion changes. Copy mode retires owned links and leaves the rendered files independent of the store. A failed operation can use the existing workspace recovery procedure. Workspace-only modules, bases and machine hooks cannot be installed into a project.

Offline replay requires a populated store. Validation reads the snapshot contents on reuse, trading local I/O for detection of edits, links and mismatched profiles. Hosts decide when to refresh moving sources and which credentials to provide.
