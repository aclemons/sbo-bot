import {
  buildCommentWebhookPayload,
  getPostedBodies,
  mockCommentAck,
  mockCommentAckFailure,
  mockFailureComment,
} from '../../src/codeberg';
import {
  mockJenkinsFailure,
  mockJenkinsSingleCodebergBuild,
} from '../../src/jenkins';
import assert from 'assert';
import supertest from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { WireMock } from 'wiremock-captain';

describe('codeberg webhook', () => {
  beforeEach(async () => {
    const wiremockEndpoint = 'http://localhost:9100';
    const mock = new WireMock(wiremockEndpoint);
    await mock.resetMappings();
  });

  describe('an HTTP POST to /codeberg/webhook', () => {
    describe('a single build is requested by an admin on a PR', () => {
      it('schedules the build', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        const { payload, mrId, commentId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });

        await mockJenkinsSingleCodebergBuild({ prId: mrId, build });
        await mockCommentAck({ commentId });

        const res = await supertest('http://localhost:9012')
          .post('/codeberg/webhook')
          .set('authorization', 'Bearer 123456')
          .send(payload);

        expect(res.statusCode).toBe(204);
      });

      it('still returns success when adding the ack reaction fails', async () => {
        expect.assertions(1);

        const build = 'system/fzf';
        const { payload, mrId, commentId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });

        await mockJenkinsSingleCodebergBuild({ prId: mrId, build });
        await mockCommentAckFailure({ commentId });

        const res = await supertest('http://localhost:9012')
          .post('/codeberg/webhook')
          .set('authorization', 'Bearer 123456')
          .send(payload);

        expect(res.statusCode).toBe(204);
      });
    });

    describe('a single build is requested by normal user', () => {
      it('rejects the comment with a thumbs-down', async () => {
        expect.assertions(3);

        const build = 'system/fzf';
        const { payload, commentId } = buildCommentWebhookPayload({
          username: 'randomuser',
          build,
        });

        await mockCommentAck({ commentId, reaction: '-1' });

        const res = await supertest('http://localhost:9012')
          .post('/codeberg/webhook')
          .set('authorization', 'Bearer 123456')
          .send(payload);

        expect(res.statusCode).toBe(204);

        const bodies = await getPostedBodies({
          endpoint: `/codeberg.org/api/v1/repos/SlackBuilds.org/slackbuilds/issues/comments/${commentId.toString()}/reactions`,
        });
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toContain('-1');
      });
    });

    describe('jenkins does not respond successfully', () => {
      it('notifies the alert users', async () => {
        expect.assertions(5);

        const build = 'system/fzf';
        const { payload, mrId } = buildCommentWebhookPayload({
          username: 'testadmin1',
          build,
        });
        assert(mrId);

        await mockJenkinsFailure({ status: 503 });
        const endpoint = await mockFailureComment({ index: mrId });

        const res = await supertest('http://localhost:9012')
          .post('/codeberg/webhook')
          .set('authorization', 'Bearer 123456')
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
