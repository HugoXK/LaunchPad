/**
 * Check Run names the control plane publishes. They live apart from the module that publishes them, so a reader that
 * only needs a name (such as the approval gate's signal sources) does not import the task engine.
 */
export const CODE_REVIEW_CHECK_NAME = 'launchpad/code-review';
