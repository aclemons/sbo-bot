import {
  buildCommentWebhookPayload,
  getPostedBodies,
  mockCommentAck,
  mockFailureComment,
} from '../../src/github';
import {
  mockJenkinsFailure,
  mockJenkinsSinglePrBuild,
} from '../../src/jenkins';
import assert from 'assert';
import supertest from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { WireMock } from 'wiremock-captain';

describe('github webhook', () => {
  beforeEach(async () => {
    const wiremockEndpoint = 'http://localhost:9100';
    const mock = new WireMock(wiremockEndpoint);
    await mock.resetMappings();
  });

  describe('an HTTP POST to /', () => {
    describe('a single build is requested by an admin on a PR', () => {
      it('schedules the build', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        const { payload, prId, commentId, signature } =
          await buildCommentWebhookPayload({
            username: 'testadmin1',
            build,
          });

        await mockJenkinsSinglePrBuild({ prId, build });
        await mockCommentAck({ commentId });

        const res = await supertest('http://localhost:9011')
          .post('/')
          .set('content-type', 'application/json')
          .set('x-github-delivery', crypto.randomUUID())
          .set('x-github-event', 'issue_comment')
          .set('x-hub-signature-256', `sha256=${signature}`)
          .send(payload);

        expect(res.statusCode).toBe(200);
      });
    });

    describe('a single build is requested by an admin on an issue', () => {
      it('schedules the build', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        const { payload, issueId, commentId, signature } =
          await buildCommentWebhookPayload({
            username: 'testadmin1',
            build,
            issue: true,
          });

        await mockJenkinsSinglePrBuild({ issueId, build });
        await mockCommentAck({ commentId });

        const res = await supertest('http://localhost:9011')
          .post('/')
          .set('content-type', 'application/json')
          .set('x-github-delivery', crypto.randomUUID())
          .set('x-github-event', 'issue_comment')
          .set('x-hub-signature-256', `sha256=${signature}`)
          .send(payload);

        expect(res.statusCode).toBe(200);
      });
    });

    describe('a single build is requested by normal user', () => {
      it('rejects the comment with a thumbs-down', async () => {
        expect.assertions(3);

        const build = 'system/fzf';
        const { payload, commentId, signature } =
          await buildCommentWebhookPayload({
            username: 'randomuser',
            build,
          });

        await mockCommentAck({ commentId, reaction: '-1' });

        const res = await supertest('http://localhost:9011')
          .post('/')
          .set('content-type', 'application/json')
          .set('x-github-delivery', crypto.randomUUID())
          .set('x-github-event', 'issue_comment')
          .set('x-hub-signature-256', `sha256=${signature}`)
          .send(payload);

        expect(res.statusCode).toBe(200);

        const bodies = await getPostedBodies({
          endpoint: `/api/v3/repos/SlackBuildsOrg/slackbuilds/issues/comments/${commentId.toString()}/reactions`,
        });
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toContain('-1');
      });
    });

    describe('jenkins does not respond successfully', () => {
      it('notifies the alert users', async () => {
        expect.assertions(5);

        const build = 'system/fzf';
        const { payload, prId, signature } = await buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });
        assert(prId);

        await mockJenkinsFailure({ status: 503 });
        const endpoint = await mockFailureComment({ index: prId });

        const res = await supertest('http://localhost:9011')
          .post('/')
          .set('content-type', 'application/json')
          .set('x-github-delivery', crypto.randomUUID())
          .set('x-github-event', 'issue_comment')
          .set('x-hub-signature-256', `sha256=${signature}`)
          .send(payload);

        expect(res.statusCode).toBe(200);

        const bodies = await getPostedBodies({ endpoint });
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toContain('@testalert1 @testalert2');
        expect(bodies[0]).toContain('HTTP 503');
        expect(bodies[0]).not.toContain('jenkinssecret');
      });
    });
  });
});
