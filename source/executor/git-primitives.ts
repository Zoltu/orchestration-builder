// The empty tree is the comparison base for a repository whose HEAD is unborn: diffing against it shows every staged/committed path as added without requiring a commit to exist. Its object id depends on the repository's hash algorithm (sha1 and sha256 differ), so it is computed inside the repository rather than hardcoded; /dev/null supplies the empty content and `-t tree` selects the tree type.
export const EMPTY_TREE_HASH_ARGS = ['hash-object', '-t', 'tree', '/dev/null'] as const

// The fixed prefix silences the pager and repository hooks (including the fsmonitor hook) and pins identity/signing via `-c`, but it cannot stop a workspace repo's configured clean filter from running during `git add`, so staging a filtered path may still execute a workspace-chosen program.
export function gitPrefix(): readonly string[] {
	return ['git', '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=Adaptive Orchestrator', '-c', 'user.email=orchestrator@localhost', '-c', 'commit.gpgsign=false']
}
