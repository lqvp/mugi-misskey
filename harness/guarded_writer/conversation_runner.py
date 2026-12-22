"""Two phases under one signed lease: prepare one conversation, then apply its decision."""
from dataclasses import replace
from datetime import datetime
import hashlib
import json

from .api_transport import MisskeyApi, scan_to_boundary
from .protected_runner import ProtectedRunner, journal_state
from .reply_transaction import (Candidate, ConversationPhase, SourceUnavailable, Stop, advance, aware,
                                     dispatch, is_addressed, visibility_profile)
from .semantic_plan import Conversation, check_source, normalize_decision, stage
from .writer_runner import TERMINAL, Identity


def create_transport(factory, identity, token, *, enabled):
    if not isinstance(identity, Identity):
        raise Stop('A pinned identity is required')
    api=factory(identity.host,token,identity.username,identity.bot_id,write_enabled=enabled)
    if (api.host,api.username,api.expected_id)!=(identity.host,identity.username,identity.bot_id):
        raise Stop('The actual transport is not the intended account')
    return api


def source_is_conversation(note, candidate, bot_id):
    """Only expose the actual verified addressed message. Final dispatch rechecks everything."""
    if not isinstance(note,dict) or (note.get('id'),note.get('userId'))!=(candidate.note_id,candidate.actor_id):
        raise Stop('Authenticated notice source does not match the candidate')
    author=note.get('user')
    if not isinstance(author,dict) or author.get('id')!=candidate.actor_id or 'host' not in author or type(author.get('isBot')) is not bool:
        raise Stop('Authenticated notice has no verifiable author')
    if (author['host'] is not None or author['isBot'] or author.get('requireSigninToViewContents',False) is not False
            or author.get('makeNotesFollowersOnlyBefore') is not None or author.get('makeNotesHiddenBefore') is not None
            or note.get('channelId') is not None or note.get('channel') is not None or note.get('cw') is not None
            or note.get('isHidden') is True or note.get('isDeleted') is True or note.get('deletedAt') is not None
            or note.get('visibility')=='followers' or not is_addressed(note,candidate,bot_id)):
        return False
    if note.get('visibility')=='specified' and (not isinstance(note.get('visibleUserIds'),list) or bot_id not in note['visibleUserIds']):
        return False
    if visibility_profile(note) is None:
        raise Stop('Cannot establish original audience for conversation')
    return isinstance(note.get('text'),str) and bool(note['text'].strip())


def save_boundary(store, state, boundary):
    if boundary==state.run.boundary:
        return state
    new=replace(state,generation=state.generation+1,run=replace(state.run,boundary=boundary,
                             cursor_generation=state.run.cursor_generation+1))
    advance(store,state,new)
    return new


def activate_conversation_policy(store, expected, now, *, operator_stopped):
    if not aware(expected) or not aware(now) or expected>=now or operator_stopped() is not True:
        raise Stop('The exact conversation floor and a stopped writer must be verified')
    start=journal_state(store); old=start.run
    if (old is None or not old.enabled or old.lease is not None or old.conversation_started is not None or
            expected<=old.activated_at or any(e.state=='pending' for e in start.entries)):
        raise Stop('Conversation policy is already set or prior writer is unresolved')
    target=replace(start,generation=start.generation+1,run=replace(old,conversation_started=expected))
    advance(store,start,target)
    return target


class ConversationRunner(ProtectedRunner):
    def __init__(self,store,*,policy_expected=None,event_signals=None):
        super().__init__(store,event_signals=event_signals)
        self.policy_expected=policy_expected

    def require_policy(self,current,now):
        if (not aware(now) or not aware(self.policy_expected) or current.run is None
                or current.run.conversation_started!=self.policy_expected or now<=self.policy_expected):
            raise Stop('Signed conversation policy floor is missing, changed, or not active')
        return current.run.conversation_started

    def prepare(self, identity, token, *, now, api_factory=MisskeyApi):
        self.require_policy(journal_state(self.store),now)
        with self.admit_tick(now) as admitted:
            if not admitted:
                return {'outcome':'not-admitted'}
            current=self.checked(); boundary=current.run.boundary
            floor=max(current.send_after,current.run.activated_at,self.require_policy(current,now))
            api=create_transport(api_factory,identity,token,enabled=False)
            captured={}
            original_notifications=api.notifications
            def capture(*,until_id=None):
                page=original_notifications(until_id=until_id)
                if isinstance(page,list):
                    for row in page:
                        if isinstance(row,dict) and row.get('type') in ('mention','reply') and isinstance(row.get('id'),str):
                            captured[row['id']]=row.get('note')
                return page
            api.notifications=capture
            events=scan_to_boundary(api,boundary)
            completed=boundary
            for nid,c in events:
                if (c is None or c.event_at<=floor or c.note_id in current.no_repeat or
                        any(e.note_id==c.note_id and (e.action=='reply' or e.state=='retired') for e in current.entries)):
                    completed=nid
                    continue
                note=captured.get(nid)
                if not source_is_conversation(note,c,identity.bot_id):
                    completed=nid
                    continue
                try:
                    created=datetime.fromisoformat(note['createdAt'].replace('Z','+00:00'))
                except (AttributeError,KeyError,TypeError,ValueError):
                    raise Stop('Authenticated notice creation time is incomplete') from None
                if aware(created) and created<=floor:
                    completed=nid
                    continue
                pages=api.counts['/api/i/notifications']
                ticket=stage(note,c,bot_id=identity.bot_id,boundary=completed,read_count=1+pages,after=floor,now=now)
                current=save_boundary(self.store,current,completed)
                phase=ConversationPhase(c.note_id,c.notification_id,c.actor_id,identity.bot_id,c.event_kind,c.event_at,ticket.source_digest,pages,note['localOnly'])
                target=replace(current,generation=current.generation+1,run=replace(current.run,conversation=phase))
                advance(self.store,current,target)
                # Private, short-lived preview. No user name/side effects/policy can be inferred from the text.
                return {'outcome':'awaiting-text','lease':self.claim,'note_id':c.note_id,'actor_id':c.actor_id,
                        'source_digest':phase.fingerprint,'text':note['text'],'staged_at':now.isoformat()}
            save_boundary(self.store,current,completed)
            return {'outcome':'caught-up'}

    def finish(self, identity, token, *, now, lease, source, decision, api_factory=MisskeyApi):
        before=journal_state(self.store); run=before.run
        self.require_policy(before,now)
        if (not aware(now) or run is None or not run.enabled or run.lease!=lease or run.conversation is None or
                run.conversation.decision_digest is not None or source!=run.conversation.fingerprint or
                any(e.state=='pending' for e in before.entries)):
            raise Stop('Not the original conversation finisher, or already claimed')
        if not 0<=(now-run.last_attempt).total_seconds()<=600:
            raise Stop('Conversation preview expired; stop without consuming the source')
        phase=run.conversation
        if not isinstance(identity,Identity) or identity.bot_id!=phase.bot_id:
            raise Stop('Conversation lease was staged for a different account')
        try:
            reply=normalize_decision(decision)
            editorial_deferred=False
        except Stop:
            reply=None
            editorial_deferred=True
        mode='deferred-editorial' if editorial_deferred else ('no-reply' if reply is None else 'reply')
        scope=[lease,phase.notification_id,phase.note_id,phase.actor_id,phase.bot_id,phase.fingerprint,mode,reply]
        digest=hashlib.sha256(json.dumps(scope,ensure_ascii=True,separators=(',',':')).encode('ascii')).hexdigest()
        reply_digest=hashlib.sha256(reply.encode('utf-8')).hexdigest() if reply is not None else None
        selected=replace(phase,decision_digest=digest,reply_text_digest=reply_digest)
        claimed=replace(before,generation=before.generation+1,run=replace(run,conversation=selected,last_attempt=now))
        advance(self.store,before,claimed)
        self.claim=lease
        try:
            api=create_transport(api_factory,identity,token,enabled=True)
            api.CAPS=dict(api.CAPS)
            api.CAPS['/api/notes/show']=min(4,8-2-phase.pages)  # Both identity reads, plus the signed count of notification pages.
            api.verify_identity()
            c=Candidate(phase.note_id,phase.actor_id,phase.event_kind,phase.event_at,phase.notification_id)
            ticket=Conversation(run.boundary,c,phase.fingerprint,1+phase.pages,run.last_attempt)
            show=api.show
            def checked_show(note_id):
                packet=show(note_id)
                if note_id==c.note_id:
                    check_source(ticket,packet,bot_id=identity.bot_id,now=now)
                return packet
            api.show=checked_show
            applied=[]
            if phase.local_only:
                applied.append(('ack',dispatch(self.journal,api,c,identity.bot_id,lambda _:True,now=now,action='ack')))
            if not applied or applied[-1][1] in TERMINAL:
                if editorial_deferred:
                    if not phase.local_only:
                        try:
                            checked_show(c.note_id)
                        except SourceUnavailable:
                            pass
                    applied.append(('reply','deferred-editorial'))
                else:
                    applied.append(('reply',dispatch(self.journal,api,c,identity.bot_id,
                             lambda _:reply,now=now,action='reply')))
            state=self.checked()
            if any(s=='deferred-budget' for _,s in applied):
                outcome='deferred-budget'
            elif editorial_deferred:
                outcome='deferred-editorial'
            else:
                if not all(s in TERMINAL for _,s in applied):
                    raise Stop('Unclassified conversation send outcome')
                state=save_boundary(self.store,state,phase.notification_id)
                outcome='conversation-processed'
            target=replace(state,generation=state.generation+1,run=replace(state.run,lease=None,conversation=None))
            advance(self.store,state,target)
            return {'outcome':outcome,'actions':applied,'reads':1+phase.pages+api.counts['/api/i']+api.counts['/api/notes/show']}
        finally:
            self.claim=None
