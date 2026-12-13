# File search

For read-only searches in bash, use `rg` instead of `grep` and `fd` instead of
`find`. `rg` searches recursively by default; do not pass `-r`, which means
`--replace` in `rg`. Keep searches scoped to the narrowest relevant directory.
When operating inside a repository, search only within that repository unless
explicitly told to inspect parent directories or the home directory.
