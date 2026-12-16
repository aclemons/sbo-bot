import { Probot } from 'probot';
import axios from 'axios';

const shutdown = () => {
  console.log('Shutting down server...');
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const JENKINS_JOB_NAME = 'slackbuilds.org-pr-check-build-package';

class JenkinsRequestError extends Error {
  constructor(
    readonly arch: string,
    readonly reason: string,
  ) {
    super(`${arch}: ${reason}`);
    this.name = 'JenkinsRequestError';
  }
}

const parseAlertUsers = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((user) => user.trim())
    .filter((user) => user.length > 0);

const buildFailureComment = (alertUsers: string[], failure: JenkinsRequestError): string =>
  `${alertUsers.map((user) => `@${user}`).join(' ')} Jenkins did not respond successfully ` +
  `when queueing the requested build (${failure.arch}: ${failure.reason}).`;

const isTriggered = (data: unknown): boolean => {
  if (typeof data !== 'object' || data === null || !('jobs' in data)) {
    return false;
  }

  const jobs = data.jobs;
  if (typeof jobs !== 'object' || jobs === null || !(JENKINS_JOB_NAME in jobs)) {
    return false;
  }

  const job = (jobs as Record<string, unknown>)[JENKINS_JOB_NAME];

  return typeof job === 'object' && job !== null && 'triggered' in job && job.triggered === true;
};

const app = (app: Probot) => {
  const allowedCommentors = (process.env.GITHUB_ADMINS ?? '').split(',');
  const allowedContributors = (process.env.GITHUB_CONTRIBUTORS ?? '').split(',');
  const jenkinsAlertUsers = parseAlertUsers(process.env.GITHUB_JENKINS_ALERT_USERS);

  app.on('issue_comment.created', async (context) => {
    context.log.info('Processing comment');

    const { payload } = context;

    if (!process.env.JENKINS_WEBHOOK || !process.env.JENKINS_WEBHOOK_SECRET) {
      context.log.info('Jenkins webhook vars not configured');
      return;
    }

    const comment = payload.comment.body.trim();
    const commentator = payload.comment.user?.login || '';
    const owner = payload.issue.user.login;

    const isPullRequestComment = 'pull_request' in payload.issue;

    const matches = isPullRequestComment
      ? /^@sbo-bot: (single-build|rebuild|build|lint) ((amd64|x86_64|arm|i586) )?([a-zA-z]+\/[a-zA-Z0-9+\-._]+)$/.exec(
          comment,
        )
      : /^@sbo-bot: (single-build|rebuild|build|lint) ((amd64|x86_64|arm|i586) )?([a-zA-z]+\/[a-zA-Z0-9+\-._]+|all)$/.exec(
          comment,
        );

    if (!matches) {
      context.log.info('Comment not a build request.');
      return;
    }

    const isAuthorised = (): boolean => {
      if (allowedCommentors.includes(commentator)) {
        return true;
      }

      context.log.info(`Comment was not made by an admin. (${commentator})`);

      if (!isPullRequestComment) {
        return false;
      }

      if (!allowedContributors.includes(commentator)) {
        context.log.info(`Comment was not made by a contributor. (${commentator})`);
        return false;
      }

      if (!allowedContributors.includes(owner)) {
        context.log.info(`Comment was not on the contributor's own PR. (${owner})`);
        return false;
      }

      return true;
    };

    const reactToComment = async (content: '+1' | '-1'): Promise<boolean> => {
      try {
        await context.octokit.rest.reactions.createForIssueComment({
          owner: context.repo().owner,
          repo: context.repo().repo,
          comment_id: payload.comment.id,
          content,
        });
      } catch (error) {
        context.log.warn(`Failed to add ${content} reaction: ${String(error)}`);
        return false;
      }

      return true;
    };

    if (!isAuthorised()) {
      if (await reactToComment('-1')) {
        context.log.info('Rejected unauthorised command with a thumbs-down reaction.');
      }

      return;
    }

    const action = matches[1] == 'lint' ? 'lint' : matches[1] == 'rebuild' ? 'rebuild' : 'build';
    const build_arch = matches[3];
    const build_package = matches[4];

    const jenkinsWebhook = process.env.JENKINS_WEBHOOK;
    const jenkinsWebhookSecret = process.env.JENKINS_WEBHOOK_SECRET;
    const isPullRequest = 'pull_request' in payload.issue && !!payload.issue.pull_request;

    const triggerBuild = async (arch: string): Promise<boolean> => {
      let response;
      try {
        response = await axios.post<unknown>(
          jenkinsWebhook,
          {
            build_arch: arch,
            gh_pr: isPullRequest ? payload.issue.number : null,
            gh_issue: isPullRequest ? null : payload.issue.number,
            build_package: build_package,
            repo: `${context.repo().owner}/${context.repo().repo}`,
            action: action,
          },
          {
            headers: {
              'Content-Type': 'application/json',
              token: jenkinsWebhookSecret,
            },
            validateStatus: () => true,
          },
        );
      } catch (error) {
        context.log.warn(`Jenkins request (${arch}) failed: ${String(error)}`);

        throw new JenkinsRequestError(arch, 'request failed');
      }

      const { data, status } = response;

      if (status !== 200) {
        context.log.warn(
          `Jenkins responded with unexpected status (${arch}): ${status.toString()}`,
        );

        throw new JenkinsRequestError(arch, `HTTP ${status.toString()}`);
      }

      context.log.info(`Received jenkins response for ${arch} trigger: ${JSON.stringify(data)}`);

      return isTriggered(data);
    };

    const arches = build_arch ? [build_arch] : ['i586', 'x86_64'];
    context.log.info(
      `Triggering ${action} of package ${build_package} for ${arches.join(' and ')}.`,
    );

    try {
      for (const arch of arches) {
        if (!(await triggerBuild(arch))) {
          context.log.info(`No job triggered (${arch}).`);
          return;
        }

        context.log.info(`Build (${arch}) was successfully scheduled.`);
      }
    } catch (error) {
      if (!(error instanceof JenkinsRequestError)) {
        throw error;
      }

      if (jenkinsAlertUsers.length === 0) {
        context.log.info('Jenkins request failed but no alert users are set.');
        return;
      }

      try {
        await context.octokit.rest.issues.createComment({
          owner: context.repo().owner,
          repo: context.repo().repo,
          issue_number: payload.issue.number,
          body: buildFailureComment(jenkinsAlertUsers, error),
        });

        context.log.info('Posted jenkins failure comment.');
      } catch (commentError) {
        context.log.warn(`Failed to post jenkins failure comment: ${String(commentError)}`);
      }

      return;
    }

    if (await reactToComment('+1')) {
      context.log.info('Confirmed build triggering with a thumbs-up reaction.');
    }
  });
};

export default app;
