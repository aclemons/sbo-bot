import {
  buildCommentWebhookPayload,
  getPostedBodies,
  mockCommentAck,
  mockCommentAckFailure,
  mockFailureComment,
} from '../../src/gitlab';
import {
  mockJenkinsFailure,
  mockJenkinsSingleMrBuild,
} from '../../src/jenkins';
import assert from 'assert';
import supertest from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { WireMock } from 'wiremock-captain';

describe('gitlab webhook', () => {
  beforeEach(async () => {
    const wiremockEndpoint = 'http://localhost:9100';
    const mock = new WireMock(wiremockEndpoint);
    await mock.resetMappings();
  });

  describe('an HTTP POST to /webhook', () => {
    describe('a single build is requested by an admin on an MR', () => {
      it('schedules the build', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const { payload, mrId, commentId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });

        await mockJenkinsSingleMrBuild({ mrId, build });
        await mockCommentAck({ mrId, commentId });

        const res = await supertest('http://localhost:9012')
          .post('/gitlab/webhook')
          .set('x-gitlab-token', '123456')

          .send(payload);

        expect(res.statusCode).toBe(204);
      });

      it('still returns success when adding the ack reaction fails', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const { payload, mrId, commentId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });

        await mockJenkinsSingleMrBuild({ mrId, build });
        await mockCommentAckFailure({ mrId, commentId });

        const res = await supertest('http://localhost:9012')
          .post('/gitlab/webhook')
          .set('x-gitlab-token', '123456')

          .send(payload);

        expect(res.statusCode).toBe(204);
      });
    });

    describe('a single build is requested by an admin on an issue', () => {
      it('schedules the build', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const { payload, issueId, commentId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
          issue: true,
        });

        await mockJenkinsSingleMrBuild({ issueId, build });
        await mockCommentAck({ issueId, commentId });

        const res = await supertest('http://localhost:9012')
          .post('/gitlab/webhook')
          .set('x-gitlab-token', '123456')

          .send(payload);

        expect(res.statusCode).toBe(204);
      });
    });

    describe('a single build is requested by normal user', () => {
      it('rejects the comment with a thumbs-down', async () => {
        expect.assertions(3);

        const build = 'system/fzf';
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const { payload, mrId, commentId } = buildCommentWebhookPayload({
          username: 'randomuser',
          build,
        });
        assert(mrId);

        await mockCommentAck({ mrId, commentId, reaction: 'thumbsdown' });

        const res = await supertest('http://localhost:9012')
          .post('/gitlab/webhook')
          .set('x-gitlab-token', '123456')
          .send(payload);

        expect(res.statusCode).toBe(204);

        const bodies = await getPostedBodies({
          endpoint: `/api/v4/projects/1309714/merge_requests/${mrId.toString()}/notes/${commentId.toString()}/award_emoji`,
        });
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toContain('thumbsdown');
      });
    });

    describe('jenkins does not respond successfully', () => {
      it('notifies the alert users', async () => {
        expect.assertions(5);

        const build = 'system/fzf';
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const { payload, mrId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });

        await mockJenkinsFailure({ status: 503 });
        const endpoint = await mockFailureComment({ mrId });

        const res = await supertest('http://localhost:9012')
          .post('/gitlab/webhook')
          .set('x-gitlab-token', '123456')
          .send(payload);

        expect(res.statusCode).toBe(204);

        const bodies = await getPostedBodies({ endpoint });
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toContain('@testalert1 @testalert2');
        expect(bodies[0]).toContain('HTTP 503');
        expect(bodies[0]).not.toContain('jenkinssecret');
      });
    });
  });
});
