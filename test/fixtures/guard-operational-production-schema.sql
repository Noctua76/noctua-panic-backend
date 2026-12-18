-- Schema-only production reproduction, captured 2026-12-06. No source rows, owners or ACLs.
-- Raw export SHA256: cdd6c6332ca226f1546fc4bd79bbead435b9e906bd529a79ba00c19ef902e89f
--
-- PostgreSQL database dump
--


-- Dumped from database version 18.6 (Debian 18.6-1.pgdg13+2)
-- Dumped by pg_dump version 18.6 (Debian 18.6-1.pgdg13+2)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public;


--
-- Name: iq_assignment_integrity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_assignment_integrity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM sites s JOIN incident_questionnaire_versions v ON v.id=NEW.version_id JOIN incident_questionnaire_definitions d ON d.id=v.definition_id JOIN incident_questionnaire_scopes sc ON sc.id=d.scope_id
 WHERE s.id=NEW.site_id AND s.company_id=NEW.company_id AND v.digest=NEW.digest AND ((NEW.mode='DEFAULT' AND sc.kind='PLATFORM' AND d.site_id IS NULL) OR (NEW.mode='CUSTOM' AND sc.company_id=NEW.company_id AND d.site_id=s.id))) THEN RAISE EXCEPTION 'INVALID_ASSIGNMENT'; END IF;
 RETURN NEW; END $$;


--
-- Name: iq_definition_integrity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_definition_integrity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM incident_questionnaire_scopes sc LEFT JOIN sites s ON s.id=NEW.site_id WHERE sc.id=NEW.scope_id AND ((sc.kind='PLATFORM' AND NEW.site_id IS NULL) OR (sc.kind='TENANT' AND s.company_id=sc.company_id))) THEN RAISE EXCEPTION 'INVALID_DEFINITION_OWNER'; END IF;
 IF NEW.active_default_version_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM incident_questionnaire_versions v JOIN incident_questionnaire_scopes sc ON sc.id=NEW.scope_id WHERE v.id=NEW.active_default_version_id AND v.definition_id=NEW.id AND v.scope_id=NEW.scope_id AND sc.kind='PLATFORM') THEN RAISE EXCEPTION 'INVALID_DEFAULT_HEAD'; END IF;
 RETURN NEW; END $$;


--
-- Name: iq_draft_identity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_draft_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM incident_questionnaire_snapshots s WHERE s.id=NEW.snapshot_id AND s.scope_id=NEW.scope_id AND s.guard_id=NEW.guard_id AND s.session_id=NEW.session_id) THEN RAISE EXCEPTION 'INVALID_DRAFT_IDENTITY'; END IF;
 IF TG_OP='UPDATE' AND (NEW.id,NEW.scope_id,NEW.snapshot_id,NEW.guard_id,NEW.session_id) IS DISTINCT FROM (OLD.id,OLD.scope_id,OLD.snapshot_id,OLD.guard_id,OLD.session_id) THEN RAISE EXCEPTION 'IMMUTABLE_DRAFT_IDENTITY'; END IF; RETURN NEW; END $$;


--
-- Name: iq_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'QUESTIONNAIRE_IMMUTABLE'; END $$;


--
-- Name: iq_incident_binding_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_incident_binding_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF (NEW.questionnaire_binding,NEW.guard_session_id,NEW.questionnaire_bound_at) IS DISTINCT FROM (OLD.questionnaire_binding,OLD.guard_session_id,OLD.questionnaire_bound_at) THEN RAISE EXCEPTION 'IMMUTABLE_INCIDENT_BINDING'; END IF; RETURN NEW; END $$;


--
-- Name: iq_legacy_identity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_legacy_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM incidents i JOIN sites s ON s.id=i.site_id JOIN guard_sessions gs ON gs.id=NEW.session_id WHERE i.id=NEW.incident_id AND i.questionnaire_binding IS NULL AND i.company_id=NEW.company_id AND s.company_id=NEW.company_id AND i.site_id=NEW.site_id AND i.guard_ref=NEW.guard_id AND gs.site_id=NEW.site_id AND gs.guard_id=NEW.guard_id) THEN RAISE EXCEPTION 'INVALID_LEGACY_DRAFT_IDENTITY'; END IF;
 IF TG_OP='UPDATE' AND (NEW.id,NEW.scope_id,NEW.company_id,NEW.incident_id,NEW.guard_id,NEW.session_id) IS DISTINCT FROM (OLD.id,OLD.scope_id,OLD.company_id,OLD.incident_id,OLD.guard_id,OLD.session_id) THEN RAISE EXCEPTION 'IMMUTABLE_LEGACY_DRAFT_IDENTITY'; END IF; RETURN NEW; END $$;


--
-- Name: iq_question_lineage(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_question_lineage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM incident_questionnaire_question_ids q JOIN incident_questionnaire_versions v ON v.definition_id=q.definition_id AND v.scope_id=q.scope_id WHERE q.id=NEW.question_id AND v.id=NEW.version_id) THEN RAISE EXCEPTION 'INVALID_QUESTION_LINEAGE'; END IF; RETURN NEW; END $$;


--
-- Name: iq_snapshot_identity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.iq_snapshot_identity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM incidents i JOIN sites s ON s.id=i.site_id JOIN guard_sessions gs ON gs.id=i.guard_session_id JOIN site_incident_questionnaire_assignments a ON a.id=NEW.assignment_id
 WHERE i.id=NEW.incident_id AND i.company_id=NEW.company_id AND s.company_id=NEW.company_id AND i.site_id=NEW.site_id AND i.guard_ref=NEW.guard_id AND gs.guard_id=NEW.guard_id AND gs.site_id=NEW.site_id AND gs.id=NEW.session_id
 AND a.scope_id=NEW.scope_id AND a.company_id=NEW.company_id AND a.site_id=NEW.site_id AND a.version_id=NEW.version_id AND a.source_scope_id=NEW.source_scope_id AND a.digest=NEW.digest
 AND i.questionnaire_binding->>'assignmentId'=a.id::text AND i.questionnaire_binding->>'versionId'=a.version_id::text AND i.questionnaire_binding->>'digest'=a.digest) THEN RAISE EXCEPTION 'INVALID_SNAPSHOT_IDENTITY'; END IF; RETURN NEW; END $$;


--
-- Name: is_company_operational_at(integer, timestamp without time zone, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_company_operational_at(p_company_id integer, p_local_timestamp timestamp without time zone, p_timezone text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT NOT EXISTS (
    SELECT 1
    FROM company_inactive_intervals inactive
    WHERE inactive.company_id = p_company_id
      AND p_local_timestamp >= (
        inactive.started_at AT TIME ZONE COALESCE(NULLIF(p_timezone, ''), 'Europe/Athens')
      )
      AND (
        inactive.ended_at IS NULL
        OR p_local_timestamp < (
          inactive.ended_at AT TIME ZONE COALESCE(NULLIF(p_timezone, ''), 'Europe/Athens')
        )
      )
  );
$$;


--
-- Name: prevent_allocated_site_prefix_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_allocated_site_prefix_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.site_prefix IS DISTINCT FROM NEW.site_prefix AND OLD.next_site_number > 1 THEN
    RAISE EXCEPTION 'Company operational site prefix is locked after site allocation';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: prevent_company_status_audit_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_company_status_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Company status audit events are immutable';
END;
$$;


--
-- Name: prevent_dashboard_rbac_audit_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_dashboard_rbac_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Dashboard RBAC audit events are immutable';
END;
$$;


--
-- Name: prevent_guard_password_audit_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_guard_password_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Guard password audit events are immutable';
END;
$$;


--
-- Name: prevent_guard_shift_report_child_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_guard_shift_report_child_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Shift Report attachments and audit events are immutable';
END;
$$;


--
-- Name: prevent_operational_site_identity_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_operational_site_identity_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF OLD.site_number IS DISTINCT FROM NEW.site_number OR
     OLD.site_code IS DISTINCT FROM NEW.site_code OR
     OLD.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'Operational Site ID and its company cannot be changed';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: prevent_patrol_history_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_patrol_history_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'Patrol operational history is immutable; create a patrol correction instead';
END;
$$;


--
-- Name: prevent_system_owner_tenant_audit_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_system_owner_tenant_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'System Owner tenant access audit is immutable';
END;
$$;


--
-- Name: protect_guard_shift_report(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.protect_guard_shift_report() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Shift Reports are immutable and cannot be deleted';
  END IF;

  IF NEW.report_number IS DISTINCT FROM OLD.report_number
    OR NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.site_id IS DISTINCT FROM OLD.site_id
    OR NEW.guard_id IS DISTINCT FROM OLD.guard_id
    OR NEW.session_id IS DISTINCT FROM OLD.session_id
    OR NEW.scheduled_shift_start IS DISTINCT FROM OLD.scheduled_shift_start
    OR NEW.scheduled_shift_end IS DISTINCT FROM OLD.scheduled_shift_end
    OR NEW.category IS DISTINCT FROM OLD.category
    OR NEW.priority IS DISTINCT FROM OLD.priority
    OR NEW.message IS DISTINCT FROM OLD.message
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Shift Report operational content is immutable';
  END IF;

  IF OLD.status = 'NEW' AND NEW.status = 'READ' THEN
    IF OLD.read_at IS NOT NULL OR OLD.read_by_admin_id IS NOT NULL
      OR NEW.read_at IS NULL OR NEW.read_by_admin_id IS NULL
      OR NEW.acknowledged_at IS NOT NULL
      OR NEW.acknowledged_by_admin_id IS NOT NULL
    THEN
      RAISE EXCEPTION 'Invalid Shift Report READ transition';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'READ' AND NEW.status = 'ACKNOWLEDGED' THEN
    IF NEW.read_at IS DISTINCT FROM OLD.read_at
      OR NEW.read_by_admin_id IS DISTINCT FROM OLD.read_by_admin_id
      OR NEW.acknowledged_at IS NULL
      OR NEW.acknowledged_by_admin_id IS NULL
    THEN
      RAISE EXCEPTION 'Invalid Shift Report ACKNOWLEDGED transition';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Invalid Shift Report status transition';
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: admin_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_sessions (
    id integer NOT NULL,
    user_id integer,
    username character varying(255),
    role character varying(255),
    login_time timestamp without time zone NOT NULL,
    last_seen timestamp without time zone,
    is_active boolean DEFAULT true,
    logout_time timestamp without time zone,
    session_duration_seconds integer,
    company_id integer,
    session_token text,
    session_end_reason character varying(40),
    tenant_context_company_id integer,
    tenant_context_mode character varying(24),
    tenant_context_started_at timestamp with time zone,
    tenant_context_elevated_at timestamp with time zone,
    tenant_context_elevated_until timestamp with time zone,
    tenant_context_reason text,
    CONSTRAINT admin_sessions_session_end_reason_check CHECK (((session_end_reason IS NULL) OR ((session_end_reason)::text = ANY ((ARRAY['logout'::character varying, 'temporary_access_expired'::character varying, 'temporary_access_revoked'::character varying, 'authorization_changed'::character varying, 'password_reset'::character varying, 'company_inactive'::character varying])::text[])))),
    CONSTRAINT tenant_context_mode_check CHECK (((tenant_context_mode IS NULL) OR ((tenant_context_mode)::text = ANY ((ARRAY['read_only'::character varying, 'administrative'::character varying])::text[]))))
);


--
-- Name: admin_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.admin_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: admin_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.admin_sessions_id_seq OWNED BY public.admin_sessions.id;


--
-- Name: alert_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alert_events (
    id integer NOT NULL,
    event_type character varying(50) NOT NULL,
    source character varying(100),
    status character varying(50),
    recipients_count integer DEFAULT 0,
    sms_sent integer DEFAULT 0,
    sms_failed integer DEFAULT 0,
    voice_attempted integer DEFAULT 0,
    voice_status character varying(50),
    created_at timestamp without time zone DEFAULT now(),
    site_id integer,
    guard_id integer,
    incident_id integer,
    recipient_phone character varying(50),
    provider character varying(50),
    provider_message_id text,
    provider_call_uuid text,
    event_payload jsonb,
    mode character varying(30),
    company_id integer,
    sms_attempted integer DEFAULT 0,
    sms_submitted integer DEFAULT 0,
    voice_submitted integer DEFAULT 0,
    voice_failed integer DEFAULT 0
);


--
-- Name: alert_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.alert_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: alert_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.alert_events_id_seq OWNED BY public.alert_events.id;


--
-- Name: alert_recipients; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alert_recipients (
    id integer NOT NULL,
    full_name character varying(255),
    phone character varying(50) NOT NULL,
    sms_enabled boolean DEFAULT true,
    voice_enabled boolean DEFAULT true,
    active boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT now(),
    company_id integer NOT NULL
);


--
-- Name: alert_recipients_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.alert_recipients_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: alert_recipients_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.alert_recipients_id_seq OWNED BY public.alert_recipients.id;


--
-- Name: auth_login_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_login_attempts (
    id bigint NOT NULL,
    surface character varying(24) NOT NULL,
    username_normalized character varying(160) NOT NULL,
    account_id bigint,
    source_ip character varying(64) NOT NULL,
    succeeded boolean DEFAULT false NOT NULL,
    attempted_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: auth_login_attempts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.auth_login_attempts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: auth_login_attempts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.auth_login_attempts_id_seq OWNED BY public.auth_login_attempts.id;


--
-- Name: auth_throttle_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_throttle_state (
    scope_type character varying(16) NOT NULL,
    scope_key character varying(240) NOT NULL,
    blocked_until timestamp with time zone NOT NULL,
    action character varying(32) NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: companies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.companies (
    id integer NOT NULL,
    name character varying(255) NOT NULL,
    status character varying(255) DEFAULT 'active'::character varying NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    legal_name character varying(255),
    contact_person character varying(255),
    email character varying(255),
    phone character varying(50),
    plan character varying(50) DEFAULT 'pilot'::character varying NOT NULL,
    start_date date,
    notes text,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    tenant_type character varying(30) DEFAULT 'customer'::character varying NOT NULL,
    timezone character varying(100) DEFAULT 'Europe/Athens'::character varying NOT NULL,
    site_prefix character varying(8) NOT NULL,
    next_site_number integer DEFAULT 1 NOT NULL,
    CONSTRAINT companies_next_site_number_positive CHECK ((next_site_number >= 1)),
    CONSTRAINT companies_plan_check CHECK (((plan)::text = ANY ((ARRAY['pilot'::character varying, 'basic'::character varying, 'professional'::character varying, 'enterprise'::character varying])::text[]))),
    CONSTRAINT companies_site_prefix_format CHECK (((site_prefix)::text ~ '^[A-Z0-9]{2,8}$'::text)),
    CONSTRAINT companies_status_check CHECK (((status)::text = ANY ((ARRAY['pilot'::character varying, 'active'::character varying, 'suspended'::character varying, 'archived'::character varying])::text[]))),
    CONSTRAINT companies_tenant_type_check CHECK (((tenant_type)::text = ANY ((ARRAY['demo'::character varying, 'customer'::character varying])::text[])))
);


--
-- Name: companies_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.companies_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: companies_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.companies_id_seq OWNED BY public.companies.id;


--
-- Name: company_inactive_intervals; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.company_inactive_intervals (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone,
    started_by integer,
    ended_by integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT company_inactive_interval_order_chk CHECK (((ended_at IS NULL) OR (ended_at >= started_at)))
);


--
-- Name: company_inactive_intervals_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.company_inactive_intervals_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: company_inactive_intervals_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.company_inactive_intervals_id_seq OWNED BY public.company_inactive_intervals.id;


--
-- Name: company_status_audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.company_status_audit_events (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    previous_status character varying(24) NOT NULL,
    new_status character varying(24) NOT NULL,
    changed_by integer NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT company_status_audit_value_chk CHECK ((((previous_status)::text = ANY ((ARRAY['active'::character varying, 'pilot'::character varying, 'inactive'::character varying])::text[])) AND ((new_status)::text = ANY ((ARRAY['active'::character varying, 'pilot'::character varying, 'inactive'::character varying])::text[])) AND ((previous_status)::text <> (new_status)::text)))
);


--
-- Name: company_status_audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.company_status_audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: company_status_audit_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.company_status_audit_events_id_seq OWNED BY public.company_status_audit_events.id;


--
-- Name: dashboard_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dashboard_permissions (
    id bigint NOT NULL,
    code character varying(120) NOT NULL,
    name character varying(160) NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    category character varying(64) NOT NULL
);


--
-- Name: dashboard_permissions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.dashboard_permissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: dashboard_permissions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.dashboard_permissions_id_seq OWNED BY public.dashboard_permissions.id;


--
-- Name: dashboard_rbac_audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dashboard_rbac_audit_events (
    id bigint NOT NULL,
    event_type character varying(64) NOT NULL,
    actor_user_id integer,
    target_user_id integer,
    role_id bigint,
    company_id integer,
    before_state jsonb,
    after_state jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dashboard_rbac_audit_event_chk CHECK (((event_type)::text = ANY ((ARRAY['ROLE_CREATED'::character varying, 'ROLE_UPDATED'::character varying, 'ROLE_DEACTIVATED'::character varying, 'ROLE_PERMISSION_CHANGED'::character varying, 'USER_ROLE_ASSIGNED'::character varying, 'USER_ROLE_CHANGED'::character varying, 'USER_PASSWORD_RESET'::character varying])::text[])))
);


--
-- Name: dashboard_rbac_audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.dashboard_rbac_audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: dashboard_rbac_audit_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.dashboard_rbac_audit_events_id_seq OWNED BY public.dashboard_rbac_audit_events.id;


--
-- Name: dashboard_role_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dashboard_role_permissions (
    role_id bigint NOT NULL,
    permission_id bigint NOT NULL
);


--
-- Name: dashboard_roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.dashboard_roles (
    id bigint NOT NULL,
    code character varying(96) NOT NULL,
    name character varying(120) NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    scope character varying(24) DEFAULT 'company'::character varying NOT NULL,
    is_system_role boolean DEFAULT false NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    authorization_version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dashboard_roles_scope_chk CHECK (((scope)::text = ANY ((ARRAY['platform'::character varying, 'company'::character varying])::text[])))
);


--
-- Name: dashboard_roles_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.dashboard_roles_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: dashboard_roles_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.dashboard_roles_id_seq OWNED BY public.dashboard_roles.id;


--
-- Name: guard_password_audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guard_password_audit_events (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    guard_id integer NOT NULL,
    actor_user_id integer,
    event_type character varying(48) NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT guard_password_audit_event_type_chk CHECK (((event_type)::text = ANY ((ARRAY['GUARD_TEMP_PASSWORD_ISSUED'::character varying, 'GUARD_PASSWORD_CHANGED'::character varying, 'GUARD_PASSWORD_RESET'::character varying])::text[])))
);


--
-- Name: guard_password_audit_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guard_password_audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guard_password_audit_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guard_password_audit_events_id_seq OWNED BY public.guard_password_audit_events.id;


--
-- Name: guard_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guard_sessions (
    id integer NOT NULL,
    guard_id integer,
    site_id integer,
    login_time timestamp without time zone DEFAULT now(),
    logout_time timestamp without time zone,
    last_heartbeat timestamp without time zone DEFAULT now(),
    status character varying(30) DEFAULT 'online'::character varying,
    device_info text,
    ip_address character varying(100),
    created_at timestamp without time zone DEFAULT now(),
    last_latitude numeric(10,8),
    last_longitude numeric(11,8),
    last_location_accuracy integer,
    last_location_at timestamp without time zone,
    last_speed numeric(8,2),
    last_battery_level integer,
    last_location_address text,
    scheduled_shift_start timestamp without time zone,
    scheduled_shift_end timestamp without time zone,
    scheduled_shift_label character varying(50),
    scheduled_shift_start_at timestamp with time zone,
    scheduled_shift_end_at timestamp with time zone,
    scheduled_shift_timezone text,
    session_token text,
    last_geocoded_latitude double precision,
    last_geocoded_longitude double precision,
    last_reverse_geocode_at timestamp with time zone
);


--
-- Name: guard_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guard_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guard_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guard_sessions_id_seq OWNED BY public.guard_sessions.id;


--
-- Name: guard_shift_report_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guard_shift_report_attachments (
    id bigint NOT NULL,
    report_id bigint NOT NULL,
    company_id integer NOT NULL,
    storage_path text NOT NULL,
    original_filename text,
    mime_type character varying(80) NOT NULL,
    file_size bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT guard_shift_report_attachment_mime_chk CHECK (((mime_type)::text = ANY ((ARRAY['image/jpeg'::character varying, 'image/png'::character varying, 'image/webp'::character varying])::text[]))),
    CONSTRAINT guard_shift_report_attachment_size_chk CHECK (((file_size > 0) AND (file_size <= 10485760)))
);


--
-- Name: guard_shift_report_attachments_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guard_shift_report_attachments_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guard_shift_report_attachments_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guard_shift_report_attachments_id_seq OWNED BY public.guard_shift_report_attachments.id;


--
-- Name: guard_shift_report_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guard_shift_report_events (
    id bigint NOT NULL,
    report_id bigint NOT NULL,
    company_id integer NOT NULL,
    event_type character varying(40) NOT NULL,
    actor_type character varying(20) NOT NULL,
    actor_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT guard_shift_report_actor_type_chk CHECK (((actor_type)::text = ANY ((ARRAY['GUARD'::character varying, 'ADMIN'::character varying])::text[]))),
    CONSTRAINT guard_shift_report_event_type_chk CHECK (((event_type)::text = ANY ((ARRAY['SHIFT_REPORT_CREATED'::character varying, 'SHIFT_REPORT_READ'::character varying, 'SHIFT_REPORT_ACKNOWLEDGED'::character varying])::text[])))
);


--
-- Name: guard_shift_report_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guard_shift_report_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guard_shift_report_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guard_shift_report_events_id_seq OWNED BY public.guard_shift_report_events.id;


--
-- Name: guard_shift_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guard_shift_reports (
    id bigint NOT NULL,
    report_number character varying(40) NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    guard_id integer NOT NULL,
    session_id integer NOT NULL,
    scheduled_shift_start timestamp without time zone,
    scheduled_shift_end timestamp without time zone,
    category character varying(40) NOT NULL,
    priority character varying(20) NOT NULL,
    message text NOT NULL,
    status character varying(20) DEFAULT 'NEW'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    read_at timestamp with time zone,
    read_by_admin_id integer,
    acknowledged_at timestamp with time zone,
    acknowledged_by_admin_id integer,
    CONSTRAINT guard_shift_reports_category_chk CHECK (((category)::text = ANY ((ARRAY['OBSERVATION'::character varying, 'FACILITY_EQUIPMENT'::character varying, 'SECURITY_CONCERN'::character varying, 'HANDOVER_NOTE'::character varying, 'OTHER'::character varying])::text[]))),
    CONSTRAINT guard_shift_reports_message_chk CHECK (((char_length(btrim(message)) >= 1) AND (char_length(btrim(message)) <= 5000))),
    CONSTRAINT guard_shift_reports_priority_chk CHECK (((priority)::text = ANY ((ARRAY['NORMAL'::character varying, 'IMPORTANT'::character varying])::text[]))),
    CONSTRAINT guard_shift_reports_shift_chk CHECK (((scheduled_shift_start IS NULL) OR (scheduled_shift_end IS NULL) OR (scheduled_shift_end > scheduled_shift_start))),
    CONSTRAINT guard_shift_reports_status_chk CHECK (((status)::text = ANY ((ARRAY['NEW'::character varying, 'READ'::character varying, 'ACKNOWLEDGED'::character varying])::text[])))
);


--
-- Name: guard_shift_reports_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guard_shift_reports_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guard_shift_reports_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guard_shift_reports_id_seq OWNED BY public.guard_shift_reports.id;


--
-- Name: guard_shifts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guard_shifts (
    id integer NOT NULL,
    company_id integer DEFAULT 1,
    guard_id integer,
    site_id integer,
    shift_start timestamp without time zone,
    shift_end timestamp without time zone,
    check_in_time timestamp without time zone,
    check_out_time timestamp without time zone,
    status character varying(255) DEFAULT 'scheduled'::character varying,
    notes character varying(255),
    created_at timestamp without time zone,
    guard_ref integer,
    last_seen timestamp without time zone,
    online boolean DEFAULT false
);


--
-- Name: guard_shifts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guard_shifts_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guard_shifts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guard_shifts_id_seq OWNED BY public.guard_shifts.id;


--
-- Name: guards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guards (
    id integer NOT NULL,
    full_name character varying(255) NOT NULL,
    username character varying(100) NOT NULL,
    phone character varying(50),
    role character varying(50) DEFAULT 'guard'::character varying,
    site_id integer,
    active boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT now(),
    password_hash text,
    employment_status text DEFAULT 'active'::text,
    assignment_status text DEFAULT 'assigned'::text,
    landline_phone text,
    mobile_phone text,
    tax_id text,
    home_address text,
    education_level text,
    foreign_languages text,
    security_experience_range text,
    guard_notes text,
    id_document_url text,
    passport_document_url text,
    photo_url text,
    criminal_record_url text,
    access_mode character varying(20) DEFAULT 'standard'::character varying NOT NULL,
    temporary_access_duration_hours integer,
    temporary_access_started_at timestamp with time zone,
    access_expires_at timestamp with time zone,
    temporary_access_group_id uuid,
    temporary_access_label character varying(120),
    temporary_access_revoked_at timestamp with time zone,
    temporary_access_activation_deadline timestamp with time zone,
    temporary_access_expiry_reason character varying(48),
    temporary_access_auto_expired_at timestamp with time zone,
    must_change_password boolean DEFAULT false NOT NULL,
    temporary_password_created_at timestamp with time zone,
    temporary_password_expires_at timestamp with time zone,
    password_changed_at timestamp with time zone,
    password_setup_token_hash text,
    password_setup_token_expires_at timestamp with time zone,
    CONSTRAINT guards_access_mode_check CHECK (((access_mode)::text = ANY ((ARRAY['standard'::character varying, 'read_only'::character varying])::text[]))),
    CONSTRAINT guards_temporary_access_duration_check CHECK (((temporary_access_duration_hours IS NULL) OR (temporary_access_duration_hours > 0)))
);


--
-- Name: guards_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.guards_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: guards_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.guards_id_seq OWNED BY public.guards.id;


--
-- Name: incident_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_events (
    id bigint NOT NULL,
    incident_id bigint,
    event_type text,
    event_status text,
    details text,
    created_at timestamp without time zone DEFAULT now()
);


--
-- Name: incident_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.incident_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: incident_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.incident_events_id_seq OWNED BY public.incident_events.id;


--
-- Name: incident_guard_responses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_guard_responses (
    id integer NOT NULL,
    incident_id integer,
    guard_id integer,
    site_id integer,
    session_id integer,
    question_key character varying(100),
    question_text text,
    answer text,
    created_at timestamp without time zone DEFAULT now()
);


--
-- Name: incident_guard_responses_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.incident_guard_responses_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: incident_guard_responses_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.incident_guard_responses_id_seq OWNED BY public.incident_guard_responses.id;


--
-- Name: incident_questionnaire_audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_audit_events (
    id uuid NOT NULL,
    scope_id uuid NOT NULL,
    site_id integer,
    actor_id integer NOT NULL,
    action text NOT NULL,
    reference_id uuid,
    outcome text NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT incident_questionnaire_audit_events_outcome_check CHECK ((outcome = ANY (ARRAY['SUCCESS'::text, 'DENIED'::text, 'CONFLICT'::text])))
);


--
-- Name: incident_questionnaire_definitions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_definitions (
    id uuid NOT NULL,
    scope_id uuid NOT NULL,
    site_id integer,
    draft_revision integer DEFAULT 0 NOT NULL,
    draft_envelope jsonb,
    active_default_version_id uuid,
    CONSTRAINT incident_questionnaire_definitions_draft_revision_check CHECK ((draft_revision >= 0))
);


--
-- Name: incident_questionnaire_drafts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_drafts (
    id uuid NOT NULL,
    scope_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    guard_id integer NOT NULL,
    session_id integer NOT NULL,
    revision integer NOT NULL,
    state text NOT NULL,
    checkpoint_envelope jsonb,
    receipt_envelope jsonb NOT NULL,
    legal_hold boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    review_flag boolean DEFAULT false NOT NULL,
    CONSTRAINT incident_questionnaire_drafts_revision_check CHECK ((revision > 0)),
    CONSTRAINT incident_questionnaire_drafts_state_check CHECK ((state = ANY (ARRAY['CHECKPOINTED'::text, 'SUBMITTED'::text, 'REVIEW_REQUIRED'::text, 'RETENTION_ONLY'::text])))
);


--
-- Name: incident_questionnaire_legacy_drafts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_legacy_drafts (
    id uuid NOT NULL,
    scope_id uuid NOT NULL,
    company_id integer NOT NULL,
    incident_id bigint NOT NULL,
    site_id integer NOT NULL,
    guard_id integer NOT NULL,
    session_id integer NOT NULL,
    revision integer NOT NULL,
    state text NOT NULL,
    association_status text CONSTRAINT incident_questionnaire_legacy_draft_association_status_not_null NOT NULL,
    checkpoint_envelope jsonb CONSTRAINT incident_questionnaire_legacy_draf_checkpoint_envelope_not_null NOT NULL,
    receipt_envelope jsonb NOT NULL,
    legal_hold boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT incident_questionnaire_legacy_drafts_association_status_check CHECK ((association_status = ANY (ARRAY['VERIFIED_SESSION'::text, 'REVIEW_REQUIRED'::text]))),
    CONSTRAINT incident_questionnaire_legacy_drafts_revision_check CHECK ((revision > 0)),
    CONSTRAINT incident_questionnaire_legacy_drafts_state_check CHECK ((state = ANY (ARRAY['CHECKPOINTED'::text, 'RETENTION_ONLY'::text, 'REVIEW_REQUIRED'::text, 'SUBMITTED'::text])))
);


--
-- Name: incident_questionnaire_question_ids; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_question_ids (
    id uuid NOT NULL,
    definition_id uuid NOT NULL,
    scope_id uuid NOT NULL,
    origin_id uuid,
    legacy_alias text
);


--
-- Name: incident_questionnaire_responses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_responses (
    submission_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    scope_id uuid NOT NULL,
    question_id uuid NOT NULL,
    answer_envelope jsonb NOT NULL
);


--
-- Name: incident_questionnaire_scopes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_scopes (
    id uuid NOT NULL,
    company_id integer,
    kind text NOT NULL,
    CONSTRAINT incident_questionnaire_scopes_check CHECK (((kind = 'PLATFORM'::text) = (company_id IS NULL))),
    CONSTRAINT incident_questionnaire_scopes_kind_check CHECK ((kind = ANY (ARRAY['PLATFORM'::text, 'TENANT'::text])))
);


--
-- Name: incident_questionnaire_snapshot_questions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_snapshot_questions (
    snapshot_id uuid NOT NULL,
    scope_id uuid NOT NULL,
    question_id uuid NOT NULL,
    "position" integer NOT NULL,
    type text NOT NULL,
    required boolean NOT NULL,
    max_length integer NOT NULL,
    provenance text NOT NULL,
    content_envelope jsonb CONSTRAINT incident_questionnaire_snapshot_quest_content_envelope_not_null NOT NULL,
    CONSTRAINT incident_questionnaire_snapshot_questions_position_check CHECK ((("position" >= 1) AND ("position" <= 12))),
    CONSTRAINT incident_questionnaire_snapshot_questions_type_check CHECK ((type = ANY (ARRAY['SHORT_TEXT'::text, 'LONG_TEXT'::text])))
);


--
-- Name: incident_questionnaire_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_snapshots (
    id uuid NOT NULL,
    incident_id bigint NOT NULL,
    scope_id uuid NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    guard_id integer NOT NULL,
    session_id integer NOT NULL,
    assignment_id uuid NOT NULL,
    source_scope_id uuid NOT NULL,
    version_id uuid NOT NULL,
    digest text NOT NULL,
    title_envelope jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: incident_questionnaire_submissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_submissions (
    id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    scope_id uuid NOT NULL,
    client_submission_id uuid CONSTRAINT incident_questionnaire_submission_client_submission_id_not_null NOT NULL,
    integrity text NOT NULL,
    integrity_key_id text NOT NULL,
    receipt_envelope jsonb NOT NULL,
    answered_count integer NOT NULL,
    submitted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT incident_questionnaire_submissions_answered_count_check CHECK (((answered_count >= 0) AND (answered_count <= 12)))
);


--
-- Name: incident_questionnaire_version_questions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_version_questions (
    version_id uuid NOT NULL,
    scope_id uuid NOT NULL,
    question_id uuid NOT NULL,
    "position" integer NOT NULL,
    type text NOT NULL,
    required boolean NOT NULL,
    max_length integer NOT NULL,
    content_envelope jsonb CONSTRAINT incident_questionnaire_version_questi_content_envelope_not_null NOT NULL,
    provenance text NOT NULL,
    CONSTRAINT incident_questionnaire_version_questions_check CHECK (((max_length >= 1) AND (max_length <=
CASE
    WHEN (type = 'SHORT_TEXT'::text) THEN 500
    ELSE 5000
END))),
    CONSTRAINT incident_questionnaire_version_questions_position_check CHECK ((("position" >= 1) AND ("position" <= 12))),
    CONSTRAINT incident_questionnaire_version_questions_provenance_check CHECK ((provenance = ANY (ARRAY['PLATFORM_DEFAULT'::text, 'COMPANY_CUSTOM'::text]))),
    CONSTRAINT incident_questionnaire_version_questions_type_check CHECK ((type = ANY (ARRAY['SHORT_TEXT'::text, 'LONG_TEXT'::text])))
);


--
-- Name: incident_questionnaire_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_questionnaire_versions (
    id uuid NOT NULL,
    scope_id uuid NOT NULL,
    definition_id uuid NOT NULL,
    version_number integer NOT NULL,
    title_envelope jsonb NOT NULL,
    digest text NOT NULL,
    key_id text NOT NULL,
    published_by integer NOT NULL,
    published_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT incident_questionnaire_versions_version_number_check CHECK ((version_number > 0))
);


--
-- Name: incident_resolution_actions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incident_resolution_actions (
    id bigint NOT NULL,
    incident_id bigint,
    supervisor_notified boolean DEFAULT false,
    supervisor_name text,
    supervisor_notes text,
    guard_contacted boolean DEFAULT false,
    guard_contacted_name text,
    guard_notes text,
    residence_contacted boolean DEFAULT false,
    residence_contacted_name text,
    residence_notes text,
    admin_notes text,
    approved_by text,
    approved_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT now(),
    updated_at timestamp without time zone DEFAULT now()
);


--
-- Name: incident_resolution_actions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.incident_resolution_actions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: incident_resolution_actions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.incident_resolution_actions_id_seq OWNED BY public.incident_resolution_actions.id;


--
-- Name: incidents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.incidents (
    id bigint NOT NULL,
    incident_ref text,
    company_id integer,
    site_id bigint,
    guard_ref bigint,
    status text DEFAULT 'active'::text,
    priority text DEFAULT 'high'::text,
    trigger_time timestamp without time zone DEFAULT now(),
    resolved_time timestamp without time zone,
    auto_reset_time timestamp without time zone,
    ai_summary text,
    needs_support boolean DEFAULT false,
    created_at timestamp without time zone DEFAULT now(),
    incident_latitude numeric(10,8),
    incident_longitude numeric(11,8),
    incident_accuracy integer,
    incident_battery_level integer,
    incident_address text,
    incident_location_timestamp timestamp without time zone,
    questionnaire_binding jsonb,
    guard_session_id integer,
    questionnaire_bound_at timestamp with time zone
);


--
-- Name: incidents_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.incidents_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: incidents_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.incidents_id_seq OWNED BY public.incidents.id;


--
-- Name: operational_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operational_events (
    id integer NOT NULL,
    site_id integer NOT NULL,
    scheduled_shift_id integer,
    guard_id integer,
    guard_session_id integer,
    event_type character varying(80) NOT NULL,
    event_status character varying(30) DEFAULT 'open'::character varying NOT NULL,
    severity character varying(30) DEFAULT 'medium'::character varying NOT NULL,
    title text NOT NULL,
    description text,
    detected_at timestamp without time zone DEFAULT now() NOT NULL,
    resolved_at timestamp without time zone,
    resolution_note text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    email_status character varying(50) DEFAULT 'pending'::character varying,
    email_recipient character varying(255),
    email_sent_at timestamp without time zone,
    email_error text
);


--
-- Name: operational_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.operational_events_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: operational_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.operational_events_id_seq OWNED BY public.operational_events.id;


--
-- Name: patrol_corrections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_corrections (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    patrol_log_id bigint,
    occurrence_key character varying(220) NOT NULL,
    schedule_id bigint,
    scheduled_at timestamp without time zone,
    field_name character varying(64) NOT NULL,
    original_value text,
    corrected_value text NOT NULL,
    reason text NOT NULL,
    original_record jsonb NOT NULL,
    corrected_by integer NOT NULL,
    corrected_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT patrol_corrections_outcome_field_chk CHECK (((field_name)::text = 'outcome'::text)),
    CONSTRAINT patrol_corrections_outcome_value_chk CHECK ((corrected_value = ANY (ARRAY['MISSED'::text, 'COMPLETED'::text, 'COMPLETED_LATE'::text]))),
    CONSTRAINT patrol_corrections_reason_length_chk CHECK (((char_length(btrim(reason)) >= 10) AND (char_length(btrim(reason)) <= 1000)))
);


--
-- Name: patrol_corrections_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_corrections_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_corrections_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_corrections_id_seq OWNED BY public.patrol_corrections.id;


--
-- Name: patrol_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_logs (
    id integer NOT NULL,
    site_id integer,
    point_id integer,
    guard_id integer,
    qr_token text,
    latitude numeric,
    longitude numeric,
    accuracy numeric,
    patrol_time timestamp without time zone DEFAULT now(),
    created_at timestamp without time zone DEFAULT now(),
    scheduled_at timestamp without time zone,
    delay_minutes integer,
    completion_status text DEFAULT 'completed'::text,
    was_missed boolean DEFAULT false,
    schedule_id integer,
    schedule_type text,
    session_id integer,
    scan_available_from timestamp without time zone,
    scan_available_until timestamp without time zone,
    random_occurrence_id bigint
);


--
-- Name: patrol_logs_duplicate_archive; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_logs_duplicate_archive (
    archive_id bigint NOT NULL,
    original_patrol_log_id bigint NOT NULL,
    patrol_log jsonb NOT NULL,
    archived_at timestamp with time zone DEFAULT now() NOT NULL,
    archive_reason text NOT NULL
);


--
-- Name: patrol_logs_duplicate_archive_archive_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_logs_duplicate_archive_archive_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_logs_duplicate_archive_archive_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_logs_duplicate_archive_archive_id_seq OWNED BY public.patrol_logs_duplicate_archive.archive_id;


--
-- Name: patrol_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_logs_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_logs_id_seq OWNED BY public.patrol_logs.id;


--
-- Name: patrol_points; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_points (
    id integer NOT NULL,
    site_id integer,
    point_name character varying(255) NOT NULL,
    point_description text,
    qr_token uuid DEFAULT gen_random_uuid() NOT NULL,
    expected_interval_minutes integer,
    active boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT now()
);


--
-- Name: patrol_points_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_points_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_points_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_points_id_seq OWNED BY public.patrol_points.id;


--
-- Name: patrol_push_notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_push_notifications (
    id integer NOT NULL,
    guard_id integer NOT NULL,
    session_id integer,
    site_id integer NOT NULL,
    schedule_id integer NOT NULL,
    schedule_type text NOT NULL,
    scheduled_at timestamp without time zone NOT NULL,
    notification_type text DEFAULT 'scan_open'::text NOT NULL,
    sent_at timestamp without time zone DEFAULT now(),
    created_at timestamp without time zone DEFAULT now()
);


--
-- Name: patrol_push_notifications_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_push_notifications_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_push_notifications_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_push_notifications_id_seq OWNED BY public.patrol_push_notifications.id;


--
-- Name: patrol_scans; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_scans (
    id integer NOT NULL,
    patrol_point_id integer,
    site_id integer,
    guard_id integer,
    session_id integer,
    latitude numeric(10,8),
    longitude numeric(11,8),
    accuracy integer,
    battery_level integer,
    address text,
    scanned_at timestamp without time zone DEFAULT now()
);


--
-- Name: patrol_scans_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_scans_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_scans_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_scans_id_seq OWNED BY public.patrol_scans.id;


--
-- Name: patrol_schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.patrol_schedules (
    id integer NOT NULL,
    site_id integer,
    patrol_point_id integer,
    schedule_type character varying(50) DEFAULT 'recurring'::character varying NOT NULL,
    interval_hours integer,
    start_time time without time zone,
    end_time time without time zone,
    scheduled_date date,
    scheduled_time time without time zone,
    reminder_minutes_before integer DEFAULT 5,
    active boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT now(),
    created_by_admin_id integer,
    created_by_username text,
    created_by_role text,
    manual_status text DEFAULT 'pending'::text,
    cancelled_at timestamp without time zone,
    cancelled_by_username text,
    cancel_reason text
);


--
-- Name: patrol_schedules_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.patrol_schedules_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: patrol_schedules_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.patrol_schedules_id_seq OWNED BY public.patrol_schedules.id;


--
-- Name: push_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.push_subscriptions (
    id integer NOT NULL,
    guard_id integer NOT NULL,
    session_id integer NOT NULL,
    endpoint text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    user_agent text,
    device_name text,
    active boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT now(),
    last_seen timestamp without time zone DEFAULT now(),
    site_id integer
);


--
-- Name: push_subscriptions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.push_subscriptions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: push_subscriptions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.push_subscriptions_id_seq OWNED BY public.push_subscriptions.id;


--
-- Name: pwa_anonymous_installations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pwa_anonymous_installations (
    id bigint NOT NULL,
    installation_uuid uuid NOT NULL,
    runtime_version character varying(20) NOT NULL,
    platform character varying(50) NOT NULL,
    device_type character varying(20) NOT NULL,
    device_name character varying(100),
    os_version character varying(30),
    browser character varying(50) NOT NULL,
    browser_version character varying(30),
    standalone boolean DEFAULT false NOT NULL,
    confirmation_method character varying(30) NOT NULL,
    first_seen timestamp with time zone DEFAULT now() NOT NULL,
    last_seen timestamp with time zone DEFAULT now() NOT NULL,
    installed_at timestamp with time zone DEFAULT now() NOT NULL,
    last_ip character varying(45),
    last_user_agent text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pwa_anonymous_installations_confirmation_method_check CHECK (((confirmation_method)::text = ANY ((ARRAY['appinstalled'::character varying, 'standalone_launch'::character varying])::text[])))
);


--
-- Name: pwa_anonymous_installations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.pwa_anonymous_installations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: pwa_anonymous_installations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.pwa_anonymous_installations_id_seq OWNED BY public.pwa_anonymous_installations.id;


--
-- Name: pwa_installations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pwa_installations (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    user_id integer,
    installation_uuid uuid NOT NULL,
    runtime_version character varying(20) NOT NULL,
    platform character varying(50) NOT NULL,
    device_type character varying(20) NOT NULL,
    browser character varying(50) NOT NULL,
    browser_version character varying(30),
    standalone boolean DEFAULT false NOT NULL,
    current_state character varying(30) NOT NULL,
    install_prompt_supported boolean DEFAULT false NOT NULL,
    manifest_supported boolean DEFAULT false NOT NULL,
    service_worker_supported boolean DEFAULT false NOT NULL,
    first_seen timestamp with time zone DEFAULT now() NOT NULL,
    last_seen timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    device_name character varying(100),
    os_version character varying(30),
    last_ip character varying(45),
    last_user_agent text
);


--
-- Name: pwa_installations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.pwa_installations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: pwa_installations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.pwa_installations_id_seq OWNED BY public.pwa_installations.id;


--
-- Name: pwa_runtime_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pwa_runtime_logs (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    user_id integer,
    installation_uuid uuid NOT NULL,
    event_type character varying(50) NOT NULL,
    previous_state character varying(30),
    new_state character varying(30),
    runtime_version character varying(20) NOT NULL,
    details jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: pwa_runtime_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.pwa_runtime_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: pwa_runtime_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.pwa_runtime_logs_id_seq OWNED BY public.pwa_runtime_logs.id;


--
-- Name: random_patrol_configuration_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.random_patrol_configuration_history (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    patrol_point_id integer NOT NULL,
    admin_user_id integer NOT NULL,
    previous_enabled boolean,
    new_enabled boolean NOT NULL,
    previous_patrols_per_day integer,
    new_patrols_per_day integer CONSTRAINT random_patrol_configuration_histor_new_patrols_per_day_not_null NOT NULL,
    effective_from_date date CONSTRAINT random_patrol_configuration_histor_effective_from_date_not_null NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT random_patrol_history_count_chk CHECK (((new_patrols_per_day >= 1) AND (new_patrols_per_day <= 20)))
);


--
-- Name: random_patrol_configuration_history_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.random_patrol_configuration_history_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: random_patrol_configuration_history_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.random_patrol_configuration_history_id_seq OWNED BY public.random_patrol_configuration_history.id;


--
-- Name: random_patrol_configurations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.random_patrol_configurations (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    patrol_point_id integer NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    patrols_per_day integer NOT NULL,
    effective_from_date date NOT NULL,
    updated_by integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT random_patrol_config_count_chk CHECK (((patrols_per_day >= 1) AND (patrols_per_day <= 20)))
);


--
-- Name: random_patrol_configurations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.random_patrol_configurations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: random_patrol_configurations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.random_patrol_configurations_id_seq OWNED BY public.random_patrol_configurations.id;


--
-- Name: random_patrol_days; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.random_patrol_days (
    id bigint NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    patrol_point_id integer NOT NULL,
    local_date date NOT NULL,
    timezone character varying(80) NOT NULL,
    configured_count integer NOT NULL,
    generated_at timestamp with time zone DEFAULT now() NOT NULL,
    generation_type character varying(32) DEFAULT 'full_day'::character varying NOT NULL,
    CONSTRAINT random_patrol_day_count_chk CHECK (((configured_count >= 1) AND (configured_count <= 20))),
    CONSTRAINT random_patrol_day_generation_type_chk CHECK (((generation_type)::text = ANY ((ARRAY['full_day'::character varying, 'partial_first_day'::character varying, 'partial_reactivation'::character varying])::text[])))
);


--
-- Name: random_patrol_days_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.random_patrol_days_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: random_patrol_days_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.random_patrol_days_id_seq OWNED BY public.random_patrol_days.id;


--
-- Name: random_patrol_occurrences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.random_patrol_occurrences (
    id bigint NOT NULL,
    random_patrol_day_id bigint NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    patrol_point_id integer NOT NULL,
    sequence_number integer NOT NULL,
    scheduled_at timestamp without time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT random_patrol_occurrence_sequence_chk CHECK (((sequence_number >= 1) AND (sequence_number <= 20)))
);


--
-- Name: random_patrol_occurrences_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.random_patrol_occurrences_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: random_patrol_occurrences_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.random_patrol_occurrences_id_seq OWNED BY public.random_patrol_occurrences.id;


--
-- Name: scheduled_shift_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scheduled_shift_sessions (
    id integer NOT NULL,
    scheduled_shift_id integer,
    guard_session_id integer,
    guard_id integer,
    overlap_start timestamp without time zone,
    overlap_end timestamp without time zone,
    coverage_minutes integer,
    created_at timestamp without time zone DEFAULT now()
);


--
-- Name: scheduled_shift_sessions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.scheduled_shift_sessions_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: scheduled_shift_sessions_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.scheduled_shift_sessions_id_seq OWNED BY public.scheduled_shift_sessions.id;


--
-- Name: scheduled_shifts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scheduled_shifts (
    id integer NOT NULL,
    site_id integer,
    guard_id integer,
    guard_session_id integer,
    scheduled_start timestamp without time zone NOT NULL,
    scheduled_end timestamp without time zone NOT NULL,
    shift_label character varying(50) NOT NULL,
    status character varying(50) DEFAULT 'scheduled'::character varying,
    actual_login_time timestamp without time zone,
    actual_logout_time timestamp without time zone,
    login_delay_minutes integer,
    logout_delay_minutes integer,
    created_at timestamp without time zone DEFAULT now(),
    updated_at timestamp without time zone DEFAULT now(),
    early_logout_minutes integer,
    coverage_minutes integer,
    uncovered_minutes integer,
    coverage_percent numeric,
    coverage_status character varying
);


--
-- Name: scheduled_shifts_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.scheduled_shifts_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: scheduled_shifts_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.scheduled_shifts_id_seq OWNED BY public.scheduled_shifts.id;


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    name character varying(180) NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: security_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.security_events (
    id bigint NOT NULL,
    event_type character varying(64) NOT NULL,
    surface character varying(24) NOT NULL,
    username_normalized character varying(160),
    account_id bigint,
    source_ip character varying(64) NOT NULL,
    failed_attempt_count integer NOT NULL,
    distinct_username_count integer,
    action character varying(32) NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: security_events_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.security_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: security_events_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.security_events_id_seq OWNED BY public.security_events.id;


--
-- Name: site_incident_questionnaire_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.site_incident_questionnaire_assignments (
    id uuid NOT NULL,
    scope_id uuid NOT NULL,
    company_id integer NOT NULL,
    site_id integer NOT NULL,
    sequence integer NOT NULL,
    mode text NOT NULL,
    source_scope_id uuid CONSTRAINT site_incident_questionnaire_assignment_source_scope_id_not_null NOT NULL,
    version_id uuid NOT NULL,
    digest text NOT NULL,
    actor_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT site_incident_questionnaire_assignments_mode_check CHECK ((mode = ANY (ARRAY['DEFAULT'::text, 'CUSTOM'::text]))),
    CONSTRAINT site_incident_questionnaire_assignments_sequence_check CHECK ((sequence > 0))
);


--
-- Name: sites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sites (
    id integer NOT NULL,
    company_id integer DEFAULT 1,
    name character varying(255),
    location character varying(255),
    status character varying(255) DEFAULT 'active'::character varying,
    active_guard_id integer,
    created_at timestamp without time zone,
    required_shifts integer DEFAULT 3,
    full_address text,
    site_phone character varying(50),
    shift_schedule text,
    residence_contact_name character varying(255),
    residence_contact_phone character varying(50),
    supervisor_contact_name character varying(255),
    supervisor_contact_phone character varying(50),
    operational_notes text,
    sop_text text,
    sop_file_url text,
    coverage_type character varying(50) DEFAULT '24_7'::character varying,
    shift_rules jsonb,
    general_notes text,
    access_instructions text,
    patrol_instructions text,
    emergency_instructions text,
    special_warnings text,
    sop_title text,
    sop_version text,
    sop_updated_at timestamp without time zone,
    document_1_title text,
    document_1_url text,
    document_2_title text,
    document_2_url text,
    active_changed_at timestamp without time zone,
    active_changed_by integer,
    site_number integer NOT NULL,
    site_code character varying(24) NOT NULL,
    sop_storage_path text,
    incident_questionnaire_route jsonb,
    CONSTRAINT sites_site_code_format CHECK (((site_code)::text ~ '^[A-Z0-9]{2,8}-[0-9]{3,}$'::text)),
    CONSTRAINT sites_site_number_positive CHECK ((site_number >= 1))
);


--
-- Name: sites_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.sites_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: sites_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.sites_id_seq OWNED BY public.sites.id;


--
-- Name: system_health_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.system_health_state (
    id bigint NOT NULL,
    scope character varying(20) NOT NULL,
    company_id bigint DEFAULT 0 NOT NULL,
    service character varying(80) NOT NULL,
    status character varying(30) NOT NULL,
    last_checked_at timestamp with time zone,
    last_success_at timestamp with time zone,
    last_failure_at timestamp with time zone,
    last_error text,
    response_time_ms integer,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT system_health_state_scope_check CHECK (((scope)::text = ANY ((ARRAY['platform'::character varying, 'tenant'::character varying])::text[]))),
    CONSTRAINT system_health_state_status_check CHECK (((status)::text = ANY ((ARRAY['operational'::character varying, 'degraded'::character varying, 'offline'::character varying, 'unknown'::character varying, 'not_configured'::character varying])::text[])))
);


--
-- Name: system_health_state_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.system_health_state_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: system_health_state_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.system_health_state_id_seq OWNED BY public.system_health_state.id;


--
-- Name: system_owner_tenant_access_audit; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.system_owner_tenant_access_audit (
    id bigint NOT NULL,
    session_id integer NOT NULL,
    actor_user_id integer NOT NULL,
    actor_username character varying(180) NOT NULL,
    actor_home_company_id integer NOT NULL,
    target_company_id integer NOT NULL,
    event_type character varying(60) NOT NULL,
    mode character varying(24),
    reason text,
    request_method character varying(12),
    request_path text,
    response_status integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    request_id character varying(64),
    CONSTRAINT system_owner_tenant_access_audit_event_type_check CHECK (((event_type)::text = ANY ((ARRAY['TENANT_CONTEXT_ENTERED'::character varying, 'TENANT_ADMIN_ACCESS_ENABLED'::character varying, 'TENANT_ADMIN_ACCESS_EXPIRED'::character varying, 'TENANT_CONTEXT_EXITED'::character varying, 'TENANT_MUTATION'::character varying, 'TENANT_MUTATION_ATTEMPT'::character varying, 'TENANT_MUTATION_RESULT'::character varying])::text[])))
);


--
-- Name: system_owner_tenant_access_audit_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.system_owner_tenant_access_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: system_owner_tenant_access_audit_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.system_owner_tenant_access_audit_id_seq OWNED BY public.system_owner_tenant_access_audit.id;


--
-- Name: user_dashboard_roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_dashboard_roles (
    user_id integer NOT NULL,
    role_id bigint NOT NULL,
    assigned_by integer,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id integer NOT NULL,
    full_name character varying(255) NOT NULL,
    username character varying(100) NOT NULL,
    email character varying(255),
    phone character varying(50),
    role character varying(96) DEFAULT 'guard'::character varying NOT NULL,
    password_hash text NOT NULL,
    status character varying(50) DEFAULT 'active'::character varying NOT NULL,
    must_change_password boolean DEFAULT true NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    company_id integer DEFAULT 1 NOT NULL,
    secondary_email character varying,
    mobile_phone character varying,
    backup_phone character varying,
    updated_at timestamp without time zone DEFAULT now(),
    access_mode character varying(20) DEFAULT 'standard'::character varying NOT NULL,
    temporary_access_duration_hours integer,
    temporary_access_started_at timestamp with time zone,
    access_expires_at timestamp with time zone,
    temporary_access_group_id uuid,
    temporary_access_label character varying(120),
    temporary_access_revoked_at timestamp with time zone,
    temporary_access_activation_deadline timestamp with time zone,
    temporary_access_expiry_reason character varying(48),
    temporary_access_auto_expired_at timestamp with time zone,
    authorization_version integer DEFAULT 1 NOT NULL,
    CONSTRAINT users_access_mode_check CHECK (((access_mode)::text = ANY ((ARRAY['standard'::character varying, 'read_only'::character varying])::text[]))),
    CONSTRAINT users_temporary_access_duration_check CHECK (((temporary_access_duration_hours IS NULL) OR (temporary_access_duration_hours > 0)))
);


--
-- Name: users_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.users_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: users_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.users_id_seq OWNED BY public.users.id;


--
-- Name: admin_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_sessions ALTER COLUMN id SET DEFAULT nextval('public.admin_sessions_id_seq'::regclass);


--
-- Name: alert_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_events ALTER COLUMN id SET DEFAULT nextval('public.alert_events_id_seq'::regclass);


--
-- Name: alert_recipients id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_recipients ALTER COLUMN id SET DEFAULT nextval('public.alert_recipients_id_seq'::regclass);


--
-- Name: auth_login_attempts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_login_attempts ALTER COLUMN id SET DEFAULT nextval('public.auth_login_attempts_id_seq'::regclass);


--
-- Name: companies id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.companies ALTER COLUMN id SET DEFAULT nextval('public.companies_id_seq'::regclass);


--
-- Name: company_inactive_intervals id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_inactive_intervals ALTER COLUMN id SET DEFAULT nextval('public.company_inactive_intervals_id_seq'::regclass);


--
-- Name: company_status_audit_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_status_audit_events ALTER COLUMN id SET DEFAULT nextval('public.company_status_audit_events_id_seq'::regclass);


--
-- Name: dashboard_permissions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_permissions ALTER COLUMN id SET DEFAULT nextval('public.dashboard_permissions_id_seq'::regclass);


--
-- Name: dashboard_rbac_audit_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_rbac_audit_events ALTER COLUMN id SET DEFAULT nextval('public.dashboard_rbac_audit_events_id_seq'::regclass);


--
-- Name: dashboard_roles id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_roles ALTER COLUMN id SET DEFAULT nextval('public.dashboard_roles_id_seq'::regclass);


--
-- Name: guard_password_audit_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_password_audit_events ALTER COLUMN id SET DEFAULT nextval('public.guard_password_audit_events_id_seq'::regclass);


--
-- Name: guard_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_sessions ALTER COLUMN id SET DEFAULT nextval('public.guard_sessions_id_seq'::regclass);


--
-- Name: guard_shift_report_attachments id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_attachments ALTER COLUMN id SET DEFAULT nextval('public.guard_shift_report_attachments_id_seq'::regclass);


--
-- Name: guard_shift_report_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_events ALTER COLUMN id SET DEFAULT nextval('public.guard_shift_report_events_id_seq'::regclass);


--
-- Name: guard_shift_reports id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports ALTER COLUMN id SET DEFAULT nextval('public.guard_shift_reports_id_seq'::regclass);


--
-- Name: guard_shifts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shifts ALTER COLUMN id SET DEFAULT nextval('public.guard_shifts_id_seq'::regclass);


--
-- Name: guards id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guards ALTER COLUMN id SET DEFAULT nextval('public.guards_id_seq'::regclass);


--
-- Name: incident_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_events ALTER COLUMN id SET DEFAULT nextval('public.incident_events_id_seq'::regclass);


--
-- Name: incident_guard_responses id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_guard_responses ALTER COLUMN id SET DEFAULT nextval('public.incident_guard_responses_id_seq'::regclass);


--
-- Name: incident_resolution_actions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_resolution_actions ALTER COLUMN id SET DEFAULT nextval('public.incident_resolution_actions_id_seq'::regclass);


--
-- Name: incidents id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incidents ALTER COLUMN id SET DEFAULT nextval('public.incidents_id_seq'::regclass);


--
-- Name: operational_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operational_events ALTER COLUMN id SET DEFAULT nextval('public.operational_events_id_seq'::regclass);


--
-- Name: patrol_corrections id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_corrections ALTER COLUMN id SET DEFAULT nextval('public.patrol_corrections_id_seq'::regclass);


--
-- Name: patrol_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs ALTER COLUMN id SET DEFAULT nextval('public.patrol_logs_id_seq'::regclass);


--
-- Name: patrol_logs_duplicate_archive archive_id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs_duplicate_archive ALTER COLUMN archive_id SET DEFAULT nextval('public.patrol_logs_duplicate_archive_archive_id_seq'::regclass);


--
-- Name: patrol_points id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_points ALTER COLUMN id SET DEFAULT nextval('public.patrol_points_id_seq'::regclass);


--
-- Name: patrol_push_notifications id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_push_notifications ALTER COLUMN id SET DEFAULT nextval('public.patrol_push_notifications_id_seq'::regclass);


--
-- Name: patrol_scans id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_scans ALTER COLUMN id SET DEFAULT nextval('public.patrol_scans_id_seq'::regclass);


--
-- Name: patrol_schedules id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_schedules ALTER COLUMN id SET DEFAULT nextval('public.patrol_schedules_id_seq'::regclass);


--
-- Name: push_subscriptions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_subscriptions ALTER COLUMN id SET DEFAULT nextval('public.push_subscriptions_id_seq'::regclass);


--
-- Name: pwa_anonymous_installations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_anonymous_installations ALTER COLUMN id SET DEFAULT nextval('public.pwa_anonymous_installations_id_seq'::regclass);


--
-- Name: pwa_installations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_installations ALTER COLUMN id SET DEFAULT nextval('public.pwa_installations_id_seq'::regclass);


--
-- Name: pwa_runtime_logs id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_runtime_logs ALTER COLUMN id SET DEFAULT nextval('public.pwa_runtime_logs_id_seq'::regclass);


--
-- Name: random_patrol_configuration_history id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configuration_history ALTER COLUMN id SET DEFAULT nextval('public.random_patrol_configuration_history_id_seq'::regclass);


--
-- Name: random_patrol_configurations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations ALTER COLUMN id SET DEFAULT nextval('public.random_patrol_configurations_id_seq'::regclass);


--
-- Name: random_patrol_days id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_days ALTER COLUMN id SET DEFAULT nextval('public.random_patrol_days_id_seq'::regclass);


--
-- Name: random_patrol_occurrences id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences ALTER COLUMN id SET DEFAULT nextval('public.random_patrol_occurrences_id_seq'::regclass);


--
-- Name: scheduled_shift_sessions id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shift_sessions ALTER COLUMN id SET DEFAULT nextval('public.scheduled_shift_sessions_id_seq'::regclass);


--
-- Name: scheduled_shifts id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shifts ALTER COLUMN id SET DEFAULT nextval('public.scheduled_shifts_id_seq'::regclass);


--
-- Name: security_events id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events ALTER COLUMN id SET DEFAULT nextval('public.security_events_id_seq'::regclass);


--
-- Name: sites id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites ALTER COLUMN id SET DEFAULT nextval('public.sites_id_seq'::regclass);


--
-- Name: system_health_state id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_health_state ALTER COLUMN id SET DEFAULT nextval('public.system_health_state_id_seq'::regclass);


--
-- Name: system_owner_tenant_access_audit id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_owner_tenant_access_audit ALTER COLUMN id SET DEFAULT nextval('public.system_owner_tenant_access_audit_id_seq'::regclass);


--
-- Name: users id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users ALTER COLUMN id SET DEFAULT nextval('public.users_id_seq'::regclass);


--
-- Name: admin_sessions admin_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_sessions
    ADD CONSTRAINT admin_sessions_pkey PRIMARY KEY (id);


--
-- Name: alert_events alert_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_events
    ADD CONSTRAINT alert_events_pkey PRIMARY KEY (id);


--
-- Name: alert_recipients alert_recipients_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_recipients
    ADD CONSTRAINT alert_recipients_pkey PRIMARY KEY (id);


--
-- Name: auth_login_attempts auth_login_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_login_attempts
    ADD CONSTRAINT auth_login_attempts_pkey PRIMARY KEY (id);


--
-- Name: auth_throttle_state auth_throttle_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_throttle_state
    ADD CONSTRAINT auth_throttle_state_pkey PRIMARY KEY (scope_type, scope_key);


--
-- Name: companies companies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.companies
    ADD CONSTRAINT companies_pkey PRIMARY KEY (id);


--
-- Name: company_inactive_intervals company_inactive_intervals_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_inactive_intervals
    ADD CONSTRAINT company_inactive_intervals_pkey PRIMARY KEY (id);


--
-- Name: company_status_audit_events company_status_audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_status_audit_events
    ADD CONSTRAINT company_status_audit_events_pkey PRIMARY KEY (id);


--
-- Name: dashboard_permissions dashboard_permissions_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_permissions
    ADD CONSTRAINT dashboard_permissions_code_key UNIQUE (code);


--
-- Name: dashboard_permissions dashboard_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_permissions
    ADD CONSTRAINT dashboard_permissions_pkey PRIMARY KEY (id);


--
-- Name: dashboard_rbac_audit_events dashboard_rbac_audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_rbac_audit_events
    ADD CONSTRAINT dashboard_rbac_audit_events_pkey PRIMARY KEY (id);


--
-- Name: dashboard_role_permissions dashboard_role_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_role_permissions
    ADD CONSTRAINT dashboard_role_permissions_pkey PRIMARY KEY (role_id, permission_id);


--
-- Name: dashboard_roles dashboard_roles_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_roles
    ADD CONSTRAINT dashboard_roles_code_key UNIQUE (code);


--
-- Name: dashboard_roles dashboard_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_roles
    ADD CONSTRAINT dashboard_roles_pkey PRIMARY KEY (id);


--
-- Name: guard_password_audit_events guard_password_audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_password_audit_events
    ADD CONSTRAINT guard_password_audit_events_pkey PRIMARY KEY (id);


--
-- Name: guard_sessions guard_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_sessions
    ADD CONSTRAINT guard_sessions_pkey PRIMARY KEY (id);


--
-- Name: guard_shift_report_attachments guard_shift_report_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_attachments
    ADD CONSTRAINT guard_shift_report_attachments_pkey PRIMARY KEY (id);


--
-- Name: guard_shift_report_attachments guard_shift_report_attachments_storage_path_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_attachments
    ADD CONSTRAINT guard_shift_report_attachments_storage_path_key UNIQUE (storage_path);


--
-- Name: guard_shift_report_events guard_shift_report_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_events
    ADD CONSTRAINT guard_shift_report_events_pkey PRIMARY KEY (id);


--
-- Name: guard_shift_reports guard_shift_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_pkey PRIMARY KEY (id);


--
-- Name: guard_shift_reports guard_shift_reports_report_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_report_number_key UNIQUE (report_number);


--
-- Name: guard_shifts guard_shifts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shifts
    ADD CONSTRAINT guard_shifts_pkey PRIMARY KEY (id);


--
-- Name: guards guards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guards
    ADD CONSTRAINT guards_pkey PRIMARY KEY (id);


--
-- Name: guards guards_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guards
    ADD CONSTRAINT guards_username_key UNIQUE (username);


--
-- Name: incident_events incident_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_events
    ADD CONSTRAINT incident_events_pkey PRIMARY KEY (id);


--
-- Name: incident_guard_responses incident_guard_responses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_guard_responses
    ADD CONSTRAINT incident_guard_responses_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_audit_events incident_questionnaire_audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_audit_events
    ADD CONSTRAINT incident_questionnaire_audit_events_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_definitions incident_questionnaire_definitions_id_scope_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_definitions
    ADD CONSTRAINT incident_questionnaire_definitions_id_scope_id_key UNIQUE (id, scope_id);


--
-- Name: incident_questionnaire_definitions incident_questionnaire_definitions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_definitions
    ADD CONSTRAINT incident_questionnaire_definitions_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_definitions incident_questionnaire_definitions_site_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_definitions
    ADD CONSTRAINT incident_questionnaire_definitions_site_id_key UNIQUE (site_id);


--
-- Name: incident_questionnaire_drafts incident_questionnaire_drafts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_drafts
    ADD CONSTRAINT incident_questionnaire_drafts_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_drafts incident_questionnaire_drafts_snapshot_id_guard_id_session__key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_drafts
    ADD CONSTRAINT incident_questionnaire_drafts_snapshot_id_guard_id_session__key UNIQUE (snapshot_id, guard_id, session_id);


--
-- Name: incident_questionnaire_legacy_drafts incident_questionnaire_legacy_drafts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_legacy_drafts
    ADD CONSTRAINT incident_questionnaire_legacy_drafts_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_legacy_drafts incident_questionnaire_legacy_incident_id_guard_id_session__key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_legacy_drafts
    ADD CONSTRAINT incident_questionnaire_legacy_incident_id_guard_id_session__key UNIQUE (incident_id, guard_id, session_id);


--
-- Name: incident_questionnaire_question_ids incident_questionnaire_question_ids_id_scope_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_question_ids
    ADD CONSTRAINT incident_questionnaire_question_ids_id_scope_id_key UNIQUE (id, scope_id);


--
-- Name: incident_questionnaire_question_ids incident_questionnaire_question_ids_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_question_ids
    ADD CONSTRAINT incident_questionnaire_question_ids_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_responses incident_questionnaire_responses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_responses
    ADD CONSTRAINT incident_questionnaire_responses_pkey PRIMARY KEY (submission_id, question_id);


--
-- Name: incident_questionnaire_scopes incident_questionnaire_scopes_company_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_scopes
    ADD CONSTRAINT incident_questionnaire_scopes_company_id_key UNIQUE (company_id);


--
-- Name: incident_questionnaire_scopes incident_questionnaire_scopes_id_company_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_scopes
    ADD CONSTRAINT incident_questionnaire_scopes_id_company_id_key UNIQUE (id, company_id);


--
-- Name: incident_questionnaire_scopes incident_questionnaire_scopes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_scopes
    ADD CONSTRAINT incident_questionnaire_scopes_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_snapshot_questions incident_questionnaire_snapsh_snapshot_id_question_id_scope_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshot_questions
    ADD CONSTRAINT incident_questionnaire_snapsh_snapshot_id_question_id_scope_key UNIQUE (snapshot_id, question_id, scope_id);


--
-- Name: incident_questionnaire_snapshot_questions incident_questionnaire_snapshot_questi_snapshot_id_position_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshot_questions
    ADD CONSTRAINT incident_questionnaire_snapshot_questi_snapshot_id_position_key UNIQUE (snapshot_id, "position");


--
-- Name: incident_questionnaire_snapshot_questions incident_questionnaire_snapshot_questions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshot_questions
    ADD CONSTRAINT incident_questionnaire_snapshot_questions_pkey PRIMARY KEY (snapshot_id, question_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_id_scope_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_id_scope_id_key UNIQUE (id, scope_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_incident_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_incident_id_key UNIQUE (incident_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_submissions incident_questionnaire_submissions_id_snapshot_id_scope_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_submissions
    ADD CONSTRAINT incident_questionnaire_submissions_id_snapshot_id_scope_id_key UNIQUE (id, snapshot_id, scope_id);


--
-- Name: incident_questionnaire_submissions incident_questionnaire_submissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_submissions
    ADD CONSTRAINT incident_questionnaire_submissions_pkey PRIMARY KEY (id);


--
-- Name: incident_questionnaire_submissions incident_questionnaire_submissions_snapshot_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_submissions
    ADD CONSTRAINT incident_questionnaire_submissions_snapshot_id_key UNIQUE (snapshot_id);


--
-- Name: incident_questionnaire_versions incident_questionnaire_version_definition_id_version_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_versions
    ADD CONSTRAINT incident_questionnaire_version_definition_id_version_number_key UNIQUE (definition_id, version_number);


--
-- Name: incident_questionnaire_version_questions incident_questionnaire_version_question_version_id_position_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_version_questions
    ADD CONSTRAINT incident_questionnaire_version_question_version_id_position_key UNIQUE (version_id, "position");


--
-- Name: incident_questionnaire_version_questions incident_questionnaire_version_questions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_version_questions
    ADD CONSTRAINT incident_questionnaire_version_questions_pkey PRIMARY KEY (version_id, question_id);


--
-- Name: incident_questionnaire_versions incident_questionnaire_versions_id_scope_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_versions
    ADD CONSTRAINT incident_questionnaire_versions_id_scope_id_key UNIQUE (id, scope_id);


--
-- Name: incident_questionnaire_versions incident_questionnaire_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_versions
    ADD CONSTRAINT incident_questionnaire_versions_pkey PRIMARY KEY (id);


--
-- Name: incident_resolution_actions incident_resolution_actions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_resolution_actions
    ADD CONSTRAINT incident_resolution_actions_pkey PRIMARY KEY (id);


--
-- Name: incidents incidents_incident_ref_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incidents
    ADD CONSTRAINT incidents_incident_ref_key UNIQUE (incident_ref);


--
-- Name: incidents incidents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incidents
    ADD CONSTRAINT incidents_pkey PRIMARY KEY (id);


--
-- Name: operational_events operational_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operational_events
    ADD CONSTRAINT operational_events_pkey PRIMARY KEY (id);


--
-- Name: patrol_corrections patrol_corrections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_corrections
    ADD CONSTRAINT patrol_corrections_pkey PRIMARY KEY (id);


--
-- Name: patrol_logs_duplicate_archive patrol_logs_duplicate_archive_original_patrol_log_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs_duplicate_archive
    ADD CONSTRAINT patrol_logs_duplicate_archive_original_patrol_log_id_key UNIQUE (original_patrol_log_id);


--
-- Name: patrol_logs_duplicate_archive patrol_logs_duplicate_archive_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs_duplicate_archive
    ADD CONSTRAINT patrol_logs_duplicate_archive_pkey PRIMARY KEY (archive_id);


--
-- Name: patrol_logs patrol_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs
    ADD CONSTRAINT patrol_logs_pkey PRIMARY KEY (id);


--
-- Name: patrol_points patrol_points_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_points
    ADD CONSTRAINT patrol_points_pkey PRIMARY KEY (id);


--
-- Name: patrol_points patrol_points_qr_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_points
    ADD CONSTRAINT patrol_points_qr_token_key UNIQUE (qr_token);


--
-- Name: patrol_push_notifications patrol_push_notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_push_notifications
    ADD CONSTRAINT patrol_push_notifications_pkey PRIMARY KEY (id);


--
-- Name: patrol_scans patrol_scans_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_scans
    ADD CONSTRAINT patrol_scans_pkey PRIMARY KEY (id);


--
-- Name: patrol_schedules patrol_schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_schedules
    ADD CONSTRAINT patrol_schedules_pkey PRIMARY KEY (id);


--
-- Name: push_subscriptions push_subscriptions_endpoint_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_endpoint_key UNIQUE (endpoint);


--
-- Name: push_subscriptions push_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.push_subscriptions
    ADD CONSTRAINT push_subscriptions_pkey PRIMARY KEY (id);


--
-- Name: pwa_anonymous_installations pwa_anonymous_installations_installation_uuid_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_anonymous_installations
    ADD CONSTRAINT pwa_anonymous_installations_installation_uuid_key UNIQUE (installation_uuid);


--
-- Name: pwa_anonymous_installations pwa_anonymous_installations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_anonymous_installations
    ADD CONSTRAINT pwa_anonymous_installations_pkey PRIMARY KEY (id);


--
-- Name: pwa_installations pwa_installations_installation_uuid_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_installations
    ADD CONSTRAINT pwa_installations_installation_uuid_key UNIQUE (installation_uuid);


--
-- Name: pwa_installations pwa_installations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_installations
    ADD CONSTRAINT pwa_installations_pkey PRIMARY KEY (id);


--
-- Name: pwa_runtime_logs pwa_runtime_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_runtime_logs
    ADD CONSTRAINT pwa_runtime_logs_pkey PRIMARY KEY (id);


--
-- Name: random_patrol_configurations random_patrol_config_scope_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations
    ADD CONSTRAINT random_patrol_config_scope_uniq UNIQUE (company_id, site_id, patrol_point_id);


--
-- Name: random_patrol_configuration_history random_patrol_configuration_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configuration_history
    ADD CONSTRAINT random_patrol_configuration_history_pkey PRIMARY KEY (id);


--
-- Name: random_patrol_configurations random_patrol_configurations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations
    ADD CONSTRAINT random_patrol_configurations_pkey PRIMARY KEY (id);


--
-- Name: random_patrol_days random_patrol_day_scope_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_days
    ADD CONSTRAINT random_patrol_day_scope_uniq UNIQUE (company_id, site_id, patrol_point_id, local_date);


--
-- Name: random_patrol_days random_patrol_days_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_days
    ADD CONSTRAINT random_patrol_days_pkey PRIMARY KEY (id);


--
-- Name: random_patrol_occurrences random_patrol_occurrence_sequence_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrence_sequence_uniq UNIQUE (random_patrol_day_id, sequence_number);


--
-- Name: random_patrol_occurrences random_patrol_occurrence_time_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrence_time_uniq UNIQUE (random_patrol_day_id, scheduled_at);


--
-- Name: random_patrol_occurrences random_patrol_occurrences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrences_pkey PRIMARY KEY (id);


--
-- Name: scheduled_shift_sessions scheduled_shift_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shift_sessions
    ADD CONSTRAINT scheduled_shift_sessions_pkey PRIMARY KEY (id);


--
-- Name: scheduled_shift_sessions scheduled_shift_sessions_scheduled_shift_id_guard_session_i_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shift_sessions
    ADD CONSTRAINT scheduled_shift_sessions_scheduled_shift_id_guard_session_i_key UNIQUE (scheduled_shift_id, guard_session_id);


--
-- Name: scheduled_shifts scheduled_shifts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shifts
    ADD CONSTRAINT scheduled_shifts_pkey PRIMARY KEY (id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (name);


--
-- Name: security_events security_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events
    ADD CONSTRAINT security_events_pkey PRIMARY KEY (id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_assignments_id_scope_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_assignments_id_scope_id_key UNIQUE (id, scope_id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_assignments_pkey PRIMARY KEY (id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_assignments_site_id_sequence_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_assignments_site_id_sequence_key UNIQUE (site_id, sequence);


--
-- Name: sites sites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_pkey PRIMARY KEY (id);


--
-- Name: system_health_state system_health_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_health_state
    ADD CONSTRAINT system_health_state_pkey PRIMARY KEY (id);


--
-- Name: system_health_state system_health_state_scope_company_id_service_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_health_state
    ADD CONSTRAINT system_health_state_scope_company_id_service_key UNIQUE (scope, company_id, service);


--
-- Name: system_owner_tenant_access_audit system_owner_tenant_access_audit_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_owner_tenant_access_audit
    ADD CONSTRAINT system_owner_tenant_access_audit_pkey PRIMARY KEY (id);


--
-- Name: user_dashboard_roles user_dashboard_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_roles
    ADD CONSTRAINT user_dashboard_roles_pkey PRIMARY KEY (user_id);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: users users_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_username_key UNIQUE (username);


--
-- Name: admin_sessions_session_token_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX admin_sessions_session_token_unique ON public.admin_sessions USING btree (session_token) WHERE (session_token IS NOT NULL);


--
-- Name: auth_login_attempts_account_window_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_login_attempts_account_window_idx ON public.auth_login_attempts USING btree (surface, username_normalized, attempted_at DESC);


--
-- Name: auth_login_attempts_ip_window_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_login_attempts_ip_window_idx ON public.auth_login_attempts USING btree (source_ip, attempted_at DESC);


--
-- Name: auth_throttle_state_blocked_until_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_throttle_state_blocked_until_idx ON public.auth_throttle_state USING btree (blocked_until);


--
-- Name: companies_site_prefix_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX companies_site_prefix_unique ON public.companies USING btree (site_prefix);


--
-- Name: company_inactive_intervals_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX company_inactive_intervals_lookup_idx ON public.company_inactive_intervals USING btree (company_id, started_at, ended_at);


--
-- Name: company_inactive_intervals_open_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX company_inactive_intervals_open_idx ON public.company_inactive_intervals USING btree (company_id) WHERE (ended_at IS NULL);


--
-- Name: company_status_audit_company_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX company_status_audit_company_idx ON public.company_status_audit_events USING btree (company_id, changed_at DESC);


--
-- Name: dashboard_rbac_audit_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX dashboard_rbac_audit_created_idx ON public.dashboard_rbac_audit_events USING btree (created_at DESC);


--
-- Name: dashboard_role_permissions_permission_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX dashboard_role_permissions_permission_idx ON public.dashboard_role_permissions USING btree (permission_id);


--
-- Name: guard_password_audit_company_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_password_audit_company_idx ON public.guard_password_audit_events USING btree (company_id, created_at DESC);


--
-- Name: guard_password_audit_guard_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_password_audit_guard_idx ON public.guard_password_audit_events USING btree (guard_id, created_at DESC);


--
-- Name: guard_sessions_session_token_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX guard_sessions_session_token_key ON public.guard_sessions USING btree (session_token);


--
-- Name: guard_shift_report_attachments_company_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_report_attachments_company_idx ON public.guard_shift_report_attachments USING btree (company_id, report_id);


--
-- Name: guard_shift_report_attachments_report_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_report_attachments_report_idx ON public.guard_shift_report_attachments USING btree (report_id, created_at);


--
-- Name: guard_shift_report_events_company_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_report_events_company_idx ON public.guard_shift_report_events USING btree (company_id, created_at DESC);


--
-- Name: guard_shift_report_events_report_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_report_events_report_idx ON public.guard_shift_report_events USING btree (report_id, created_at);


--
-- Name: guard_shift_reports_company_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_reports_company_created_idx ON public.guard_shift_reports USING btree (company_id, created_at DESC);


--
-- Name: guard_shift_reports_company_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_reports_company_status_idx ON public.guard_shift_reports USING btree (company_id, status, created_at DESC);


--
-- Name: guard_shift_reports_guard_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_reports_guard_created_idx ON public.guard_shift_reports USING btree (guard_id, created_at DESC);


--
-- Name: guard_shift_reports_session_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_reports_session_created_idx ON public.guard_shift_reports USING btree (session_id, created_at DESC);


--
-- Name: guard_shift_reports_site_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guard_shift_reports_site_created_idx ON public.guard_shift_reports USING btree (site_id, created_at DESC);


--
-- Name: guards_temporary_access_group_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guards_temporary_access_group_idx ON public.guards USING btree (temporary_access_group_id) WHERE (temporary_access_group_id IS NOT NULL);


--
-- Name: idx_alert_events_call_uuid; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_events_call_uuid ON public.alert_events USING btree (provider_call_uuid) WHERE (provider_call_uuid IS NOT NULL);


--
-- Name: idx_alert_events_company_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_events_company_created ON public.alert_events USING btree (company_id, created_at DESC);


--
-- Name: idx_alert_events_company_type_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_events_company_type_created ON public.alert_events USING btree (company_id, event_type, created_at DESC);


--
-- Name: idx_alert_events_message_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_events_message_id ON public.alert_events USING btree (provider_message_id) WHERE (provider_message_id IS NOT NULL);


--
-- Name: idx_alert_recipients_company_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_alert_recipients_company_active ON public.alert_recipients USING btree (company_id, active);


--
-- Name: idx_operational_events_shift_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_operational_events_shift_id ON public.operational_events USING btree (scheduled_shift_id);


--
-- Name: idx_operational_events_site_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_operational_events_site_id ON public.operational_events USING btree (site_id);


--
-- Name: idx_operational_events_type_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_operational_events_type_status ON public.operational_events USING btree (event_type, event_status);


--
-- Name: idx_patrol_push_once; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_patrol_push_once ON public.patrol_push_notifications USING btree (guard_id, site_id, schedule_id, schedule_type, scheduled_at, notification_type);


--
-- Name: idx_push_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_active ON public.push_subscriptions USING btree (active);


--
-- Name: idx_push_guard; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_guard ON public.push_subscriptions USING btree (guard_id);


--
-- Name: idx_push_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_session ON public.push_subscriptions USING btree (session_id);


--
-- Name: idx_push_site; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_push_site ON public.push_subscriptions USING btree (site_id);


--
-- Name: idx_pwa_anonymous_installations_installed_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pwa_anonymous_installations_installed_at ON public.pwa_anonymous_installations USING btree (installed_at DESC);


--
-- Name: idx_pwa_runtime_logs_company; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pwa_runtime_logs_company ON public.pwa_runtime_logs USING btree (company_id);


--
-- Name: idx_pwa_runtime_logs_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pwa_runtime_logs_created ON public.pwa_runtime_logs USING btree (created_at);


--
-- Name: idx_pwa_runtime_logs_event; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pwa_runtime_logs_event ON public.pwa_runtime_logs USING btree (event_type);


--
-- Name: idx_pwa_runtime_logs_installation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pwa_runtime_logs_installation ON public.pwa_runtime_logs USING btree (installation_uuid);


--
-- Name: idx_pwa_runtime_logs_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pwa_runtime_logs_user ON public.pwa_runtime_logs USING btree (user_id);


--
-- Name: idx_system_health_state_company; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_system_health_state_company ON public.system_health_state USING btree (company_id, service);


--
-- Name: iq_audit_page; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX iq_audit_page ON public.incident_questionnaire_audit_events USING btree (scope_id, site_id, created_at, id);


--
-- Name: iq_draft_review; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX iq_draft_review ON public.incident_questionnaire_drafts USING btree (scope_id, state, updated_at);


--
-- Name: iq_one_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX iq_one_default ON public.incident_questionnaire_definitions USING btree (scope_id) WHERE (site_id IS NULL);


--
-- Name: iq_one_platform; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX iq_one_platform ON public.incident_questionnaire_scopes USING btree (kind) WHERE (kind = 'PLATFORM'::text);


--
-- Name: patrol_corrections_occurrence_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX patrol_corrections_occurrence_idx ON public.patrol_corrections USING btree (occurrence_key, corrected_at);


--
-- Name: patrol_corrections_site_time_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX patrol_corrections_site_time_idx ON public.patrol_corrections USING btree (site_id, corrected_at DESC);


--
-- Name: patrol_logs_occurrence_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX patrol_logs_occurrence_unique_idx ON public.patrol_logs USING btree (schedule_id, COALESCE(schedule_type, 'recurring'::text), scheduled_at) WHERE ((schedule_id IS NOT NULL) AND (scheduled_at IS NOT NULL));


--
-- Name: patrol_logs_random_occurrence_unique_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX patrol_logs_random_occurrence_unique_idx ON public.patrol_logs USING btree (random_occurrence_id) WHERE (random_occurrence_id IS NOT NULL);


--
-- Name: random_patrol_config_generation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX random_patrol_config_generation_idx ON public.random_patrol_configurations USING btree (enabled, effective_from_date, company_id, site_id);


--
-- Name: random_patrol_config_history_scope_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX random_patrol_config_history_scope_idx ON public.random_patrol_configuration_history USING btree (company_id, site_id, patrol_point_id, changed_at DESC);


--
-- Name: random_patrol_days_lookup_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX random_patrol_days_lookup_idx ON public.random_patrol_days USING btree (company_id, site_id, local_date, patrol_point_id);


--
-- Name: random_patrol_occurrence_board_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX random_patrol_occurrence_board_idx ON public.random_patrol_occurrences USING btree (company_id, site_id, scheduled_at);


--
-- Name: security_events_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX security_events_created_at_idx ON public.security_events USING btree (created_at DESC);


--
-- Name: sites_company_site_number_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX sites_company_site_number_unique ON public.sites USING btree (company_id, site_number);


--
-- Name: sites_site_code_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX sites_site_code_unique ON public.sites USING btree (site_code);


--
-- Name: system_owner_tenant_access_audit_request_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX system_owner_tenant_access_audit_request_idx ON public.system_owner_tenant_access_audit USING btree (request_id) WHERE (request_id IS NOT NULL);


--
-- Name: system_owner_tenant_access_audit_target_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX system_owner_tenant_access_audit_target_idx ON public.system_owner_tenant_access_audit USING btree (target_company_id, created_at DESC);


--
-- Name: unique_open_shift_delay_per_shift; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX unique_open_shift_delay_per_shift ON public.operational_events USING btree (scheduled_shift_id, event_type) WHERE (((event_type)::text = 'SHIFT_DELAY'::text) AND ((event_status)::text = 'open'::text));


--
-- Name: user_dashboard_roles_role_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_dashboard_roles_role_idx ON public.user_dashboard_roles USING btree (role_id);


--
-- Name: users_temporary_access_group_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX users_temporary_access_group_idx ON public.users USING btree (temporary_access_group_id) WHERE (temporary_access_group_id IS NOT NULL);


--
-- Name: companies allocated_site_prefix_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER allocated_site_prefix_immutable BEFORE UPDATE OF site_prefix ON public.companies FOR EACH ROW EXECUTE FUNCTION public.prevent_allocated_site_prefix_change();


--
-- Name: company_status_audit_events company_status_audit_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER company_status_audit_immutable_trigger BEFORE DELETE OR UPDATE ON public.company_status_audit_events FOR EACH ROW EXECUTE FUNCTION public.prevent_company_status_audit_mutation();


--
-- Name: dashboard_rbac_audit_events dashboard_rbac_audit_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER dashboard_rbac_audit_immutable_trigger BEFORE DELETE OR UPDATE ON public.dashboard_rbac_audit_events FOR EACH ROW EXECUTE FUNCTION public.prevent_dashboard_rbac_audit_mutation();


--
-- Name: guard_password_audit_events guard_password_audit_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guard_password_audit_immutable_trigger BEFORE DELETE OR UPDATE ON public.guard_password_audit_events FOR EACH ROW EXECUTE FUNCTION public.prevent_guard_password_audit_mutation();


--
-- Name: guard_shift_report_attachments guard_shift_report_attachments_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guard_shift_report_attachments_immutable_trigger BEFORE DELETE OR UPDATE ON public.guard_shift_report_attachments FOR EACH ROW EXECUTE FUNCTION public.prevent_guard_shift_report_child_mutation();


--
-- Name: guard_shift_report_events guard_shift_report_events_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guard_shift_report_events_immutable_trigger BEFORE DELETE OR UPDATE ON public.guard_shift_report_events FOR EACH ROW EXECUTE FUNCTION public.prevent_guard_shift_report_child_mutation();


--
-- Name: guard_shift_reports guard_shift_reports_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guard_shift_reports_immutable_trigger BEFORE DELETE OR UPDATE ON public.guard_shift_reports FOR EACH ROW EXECUTE FUNCTION public.protect_guard_shift_report();


--
-- Name: site_incident_questionnaire_assignments iq_assignment_integrity; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_assignment_integrity BEFORE INSERT ON public.site_incident_questionnaire_assignments FOR EACH ROW EXECUTE FUNCTION public.iq_assignment_integrity();


--
-- Name: incident_questionnaire_definitions iq_definition_integrity; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_definition_integrity BEFORE INSERT OR UPDATE ON public.incident_questionnaire_definitions FOR EACH ROW EXECUTE FUNCTION public.iq_definition_integrity();


--
-- Name: incident_questionnaire_drafts iq_draft_identity; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_draft_identity BEFORE INSERT OR UPDATE ON public.incident_questionnaire_drafts FOR EACH ROW EXECUTE FUNCTION public.iq_draft_identity();


--
-- Name: incident_questionnaire_audit_events iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_audit_events FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_question_ids iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_question_ids FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_responses iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_responses FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_snapshot_questions iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_snapshot_questions FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_snapshots iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_snapshots FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_submissions iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_submissions FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_version_questions iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_version_questions FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incident_questionnaire_versions iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.incident_questionnaire_versions FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: site_incident_questionnaire_assignments iq_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_immutable BEFORE DELETE OR UPDATE ON public.site_incident_questionnaire_assignments FOR EACH ROW EXECUTE FUNCTION public.iq_immutable();


--
-- Name: incidents iq_incident_binding_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_incident_binding_immutable BEFORE UPDATE ON public.incidents FOR EACH ROW EXECUTE FUNCTION public.iq_incident_binding_immutable();


--
-- Name: incident_questionnaire_legacy_drafts iq_legacy_identity; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_legacy_identity BEFORE INSERT OR UPDATE ON public.incident_questionnaire_legacy_drafts FOR EACH ROW EXECUTE FUNCTION public.iq_legacy_identity();


--
-- Name: incident_questionnaire_version_questions iq_question_lineage; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_question_lineage BEFORE INSERT ON public.incident_questionnaire_version_questions FOR EACH ROW EXECUTE FUNCTION public.iq_question_lineage();


--
-- Name: incident_questionnaire_snapshots iq_snapshot_identity; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER iq_snapshot_identity BEFORE INSERT ON public.incident_questionnaire_snapshots FOR EACH ROW EXECUTE FUNCTION public.iq_snapshot_identity();


--
-- Name: sites operational_site_identity_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER operational_site_identity_immutable BEFORE UPDATE OF site_number, site_code, company_id ON public.sites FOR EACH ROW EXECUTE FUNCTION public.prevent_operational_site_identity_change();


--
-- Name: patrol_corrections patrol_corrections_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER patrol_corrections_immutable_trigger BEFORE DELETE OR UPDATE ON public.patrol_corrections FOR EACH ROW EXECUTE FUNCTION public.prevent_patrol_history_mutation();


--
-- Name: patrol_logs patrol_logs_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER patrol_logs_immutable_trigger BEFORE DELETE OR UPDATE ON public.patrol_logs FOR EACH ROW EXECUTE FUNCTION public.prevent_patrol_history_mutation();


--
-- Name: random_patrol_configuration_history random_patrol_configuration_history_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER random_patrol_configuration_history_immutable_trigger BEFORE DELETE OR UPDATE ON public.random_patrol_configuration_history FOR EACH ROW EXECUTE FUNCTION public.prevent_patrol_history_mutation();


--
-- Name: random_patrol_days random_patrol_days_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER random_patrol_days_immutable_trigger BEFORE DELETE OR UPDATE ON public.random_patrol_days FOR EACH ROW EXECUTE FUNCTION public.prevent_patrol_history_mutation();


--
-- Name: random_patrol_occurrences random_patrol_occurrences_immutable_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER random_patrol_occurrences_immutable_trigger BEFORE DELETE OR UPDATE ON public.random_patrol_occurrences FOR EACH ROW EXECUTE FUNCTION public.prevent_patrol_history_mutation();


--
-- Name: system_owner_tenant_access_audit system_owner_tenant_access_audit_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER system_owner_tenant_access_audit_immutable BEFORE DELETE OR UPDATE ON public.system_owner_tenant_access_audit FOR EACH ROW EXECUTE FUNCTION public.prevent_system_owner_tenant_audit_mutation();


--
-- Name: admin_sessions admin_sessions_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_sessions
    ADD CONSTRAINT admin_sessions_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: admin_sessions admin_sessions_tenant_context_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_sessions
    ADD CONSTRAINT admin_sessions_tenant_context_company_id_fkey FOREIGN KEY (tenant_context_company_id) REFERENCES public.companies(id) ON DELETE SET NULL;


--
-- Name: alert_recipients alert_recipients_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alert_recipients
    ADD CONSTRAINT alert_recipients_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: company_inactive_intervals company_inactive_intervals_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_inactive_intervals
    ADD CONSTRAINT company_inactive_intervals_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: company_inactive_intervals company_inactive_intervals_ended_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_inactive_intervals
    ADD CONSTRAINT company_inactive_intervals_ended_by_fkey FOREIGN KEY (ended_by) REFERENCES public.users(id);


--
-- Name: company_inactive_intervals company_inactive_intervals_started_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_inactive_intervals
    ADD CONSTRAINT company_inactive_intervals_started_by_fkey FOREIGN KEY (started_by) REFERENCES public.users(id);


--
-- Name: company_status_audit_events company_status_audit_events_changed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_status_audit_events
    ADD CONSTRAINT company_status_audit_events_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES public.users(id);


--
-- Name: company_status_audit_events company_status_audit_events_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.company_status_audit_events
    ADD CONSTRAINT company_status_audit_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: dashboard_rbac_audit_events dashboard_rbac_audit_events_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_rbac_audit_events
    ADD CONSTRAINT dashboard_rbac_audit_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


--
-- Name: dashboard_rbac_audit_events dashboard_rbac_audit_events_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_rbac_audit_events
    ADD CONSTRAINT dashboard_rbac_audit_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: dashboard_rbac_audit_events dashboard_rbac_audit_events_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_rbac_audit_events
    ADD CONSTRAINT dashboard_rbac_audit_events_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.dashboard_roles(id);


--
-- Name: dashboard_rbac_audit_events dashboard_rbac_audit_events_target_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_rbac_audit_events
    ADD CONSTRAINT dashboard_rbac_audit_events_target_user_id_fkey FOREIGN KEY (target_user_id) REFERENCES public.users(id);


--
-- Name: dashboard_role_permissions dashboard_role_permissions_permission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_role_permissions
    ADD CONSTRAINT dashboard_role_permissions_permission_id_fkey FOREIGN KEY (permission_id) REFERENCES public.dashboard_permissions(id) ON DELETE CASCADE;


--
-- Name: dashboard_role_permissions dashboard_role_permissions_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.dashboard_role_permissions
    ADD CONSTRAINT dashboard_role_permissions_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.dashboard_roles(id) ON DELETE CASCADE;


--
-- Name: guard_password_audit_events guard_password_audit_events_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_password_audit_events
    ADD CONSTRAINT guard_password_audit_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


--
-- Name: guard_password_audit_events guard_password_audit_events_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_password_audit_events
    ADD CONSTRAINT guard_password_audit_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: guard_password_audit_events guard_password_audit_events_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_password_audit_events
    ADD CONSTRAINT guard_password_audit_events_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: guard_password_audit_events guard_password_audit_events_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_password_audit_events
    ADD CONSTRAINT guard_password_audit_events_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: guard_sessions guard_sessions_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_sessions
    ADD CONSTRAINT guard_sessions_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: guard_sessions guard_sessions_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_sessions
    ADD CONSTRAINT guard_sessions_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: guard_shift_report_attachments guard_shift_report_attachments_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_attachments
    ADD CONSTRAINT guard_shift_report_attachments_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: guard_shift_report_attachments guard_shift_report_attachments_report_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_attachments
    ADD CONSTRAINT guard_shift_report_attachments_report_id_fkey FOREIGN KEY (report_id) REFERENCES public.guard_shift_reports(id) ON DELETE RESTRICT;


--
-- Name: guard_shift_report_events guard_shift_report_events_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_events
    ADD CONSTRAINT guard_shift_report_events_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: guard_shift_report_events guard_shift_report_events_report_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_report_events
    ADD CONSTRAINT guard_shift_report_events_report_id_fkey FOREIGN KEY (report_id) REFERENCES public.guard_shift_reports(id) ON DELETE RESTRICT;


--
-- Name: guard_shift_reports guard_shift_reports_acknowledged_by_admin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_acknowledged_by_admin_id_fkey FOREIGN KEY (acknowledged_by_admin_id) REFERENCES public.users(id);


--
-- Name: guard_shift_reports guard_shift_reports_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: guard_shift_reports guard_shift_reports_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: guard_shift_reports guard_shift_reports_read_by_admin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_read_by_admin_id_fkey FOREIGN KEY (read_by_admin_id) REFERENCES public.users(id);


--
-- Name: guard_shift_reports guard_shift_reports_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.guard_sessions(id);


--
-- Name: guard_shift_reports guard_shift_reports_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shift_reports
    ADD CONSTRAINT guard_shift_reports_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: guard_shifts guard_shifts_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guard_shifts
    ADD CONSTRAINT guard_shifts_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: incident_events incident_events_incident_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_events
    ADD CONSTRAINT incident_events_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES public.incidents(id) ON DELETE CASCADE;


--
-- Name: incident_guard_responses incident_guard_responses_incident_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_guard_responses
    ADD CONSTRAINT incident_guard_responses_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES public.incidents(id) ON DELETE CASCADE;


--
-- Name: incident_questionnaire_audit_events incident_questionnaire_audit_events_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_audit_events
    ADD CONSTRAINT incident_questionnaire_audit_events_scope_id_fkey FOREIGN KEY (scope_id) REFERENCES public.incident_questionnaire_scopes(id);


--
-- Name: incident_questionnaire_definitions incident_questionnaire_definitions_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_definitions
    ADD CONSTRAINT incident_questionnaire_definitions_scope_id_fkey FOREIGN KEY (scope_id) REFERENCES public.incident_questionnaire_scopes(id);


--
-- Name: incident_questionnaire_definitions incident_questionnaire_definitions_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_definitions
    ADD CONSTRAINT incident_questionnaire_definitions_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: incident_questionnaire_drafts incident_questionnaire_drafts_snapshot_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_drafts
    ADD CONSTRAINT incident_questionnaire_drafts_snapshot_id_scope_id_fkey FOREIGN KEY (snapshot_id, scope_id) REFERENCES public.incident_questionnaire_snapshots(id, scope_id);


--
-- Name: incident_questionnaire_legacy_drafts incident_questionnaire_legacy_drafts_incident_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_legacy_drafts
    ADD CONSTRAINT incident_questionnaire_legacy_drafts_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES public.incidents(id);


--
-- Name: incident_questionnaire_legacy_drafts incident_questionnaire_legacy_drafts_scope_id_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_legacy_drafts
    ADD CONSTRAINT incident_questionnaire_legacy_drafts_scope_id_company_id_fkey FOREIGN KEY (scope_id, company_id) REFERENCES public.incident_questionnaire_scopes(id, company_id);


--
-- Name: incident_questionnaire_question_ids incident_questionnaire_question_ids_definition_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_question_ids
    ADD CONSTRAINT incident_questionnaire_question_ids_definition_id_scope_id_fkey FOREIGN KEY (definition_id, scope_id) REFERENCES public.incident_questionnaire_definitions(id, scope_id);


--
-- Name: incident_questionnaire_responses incident_questionnaire_respon_snapshot_id_question_id_scop_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_responses
    ADD CONSTRAINT incident_questionnaire_respon_snapshot_id_question_id_scop_fkey FOREIGN KEY (snapshot_id, question_id, scope_id) REFERENCES public.incident_questionnaire_snapshot_questions(snapshot_id, question_id, scope_id);


--
-- Name: incident_questionnaire_responses incident_questionnaire_respon_submission_id_snapshot_id_sc_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_responses
    ADD CONSTRAINT incident_questionnaire_respon_submission_id_snapshot_id_sc_fkey FOREIGN KEY (submission_id, snapshot_id, scope_id) REFERENCES public.incident_questionnaire_submissions(id, snapshot_id, scope_id);


--
-- Name: incident_questionnaire_scopes incident_questionnaire_scopes_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_scopes
    ADD CONSTRAINT incident_questionnaire_scopes_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: incident_questionnaire_snapshot_questions incident_questionnaire_snapshot_quest_snapshot_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshot_questions
    ADD CONSTRAINT incident_questionnaire_snapshot_quest_snapshot_id_scope_id_fkey FOREIGN KEY (snapshot_id, scope_id) REFERENCES public.incident_questionnaire_snapshots(id, scope_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshot_version_id_source_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshot_version_id_source_scope_id_fkey FOREIGN KEY (version_id, source_scope_id) REFERENCES public.incident_questionnaire_versions(id, scope_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_assignment_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_assignment_id_scope_id_fkey FOREIGN KEY (assignment_id, scope_id) REFERENCES public.site_incident_questionnaire_assignments(id, scope_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_incident_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES public.incidents(id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_scope_id_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_scope_id_company_id_fkey FOREIGN KEY (scope_id, company_id) REFERENCES public.incident_questionnaire_scopes(id, company_id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_scope_id_fkey FOREIGN KEY (scope_id) REFERENCES public.incident_questionnaire_scopes(id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.guard_sessions(id);


--
-- Name: incident_questionnaire_snapshots incident_questionnaire_snapshots_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_snapshots
    ADD CONSTRAINT incident_questionnaire_snapshots_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: incident_questionnaire_submissions incident_questionnaire_submissions_snapshot_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_submissions
    ADD CONSTRAINT incident_questionnaire_submissions_snapshot_id_scope_id_fkey FOREIGN KEY (snapshot_id, scope_id) REFERENCES public.incident_questionnaire_snapshots(id, scope_id);


--
-- Name: incident_questionnaire_version_questions incident_questionnaire_version_questi_question_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_version_questions
    ADD CONSTRAINT incident_questionnaire_version_questi_question_id_scope_id_fkey FOREIGN KEY (question_id, scope_id) REFERENCES public.incident_questionnaire_question_ids(id, scope_id);


--
-- Name: incident_questionnaire_version_questions incident_questionnaire_version_questio_version_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_version_questions
    ADD CONSTRAINT incident_questionnaire_version_questio_version_id_scope_id_fkey FOREIGN KEY (version_id, scope_id) REFERENCES public.incident_questionnaire_versions(id, scope_id);


--
-- Name: incident_questionnaire_versions incident_questionnaire_versions_definition_id_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_versions
    ADD CONSTRAINT incident_questionnaire_versions_definition_id_scope_id_fkey FOREIGN KEY (definition_id, scope_id) REFERENCES public.incident_questionnaire_definitions(id, scope_id);


--
-- Name: incident_resolution_actions incident_resolution_actions_incident_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_resolution_actions
    ADD CONSTRAINT incident_resolution_actions_incident_id_fkey FOREIGN KEY (incident_id) REFERENCES public.incidents(id) ON DELETE CASCADE;


--
-- Name: incidents incidents_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incidents
    ADD CONSTRAINT incidents_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: incidents incidents_guard_ref_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incidents
    ADD CONSTRAINT incidents_guard_ref_fkey FOREIGN KEY (guard_ref) REFERENCES public.guards(id);


--
-- Name: incidents incidents_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incidents
    ADD CONSTRAINT incidents_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: incident_questionnaire_definitions iq_default_head; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.incident_questionnaire_definitions
    ADD CONSTRAINT iq_default_head FOREIGN KEY (active_default_version_id) REFERENCES public.incident_questionnaire_versions(id);


--
-- Name: patrol_corrections patrol_corrections_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_corrections
    ADD CONSTRAINT patrol_corrections_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: patrol_corrections patrol_corrections_corrected_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_corrections
    ADD CONSTRAINT patrol_corrections_corrected_by_fkey FOREIGN KEY (corrected_by) REFERENCES public.users(id);


--
-- Name: patrol_corrections patrol_corrections_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_corrections
    ADD CONSTRAINT patrol_corrections_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: patrol_logs patrol_logs_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs
    ADD CONSTRAINT patrol_logs_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: patrol_logs patrol_logs_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs
    ADD CONSTRAINT patrol_logs_point_id_fkey FOREIGN KEY (point_id) REFERENCES public.patrol_points(id);


--
-- Name: patrol_logs patrol_logs_random_occurrence_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs
    ADD CONSTRAINT patrol_logs_random_occurrence_id_fkey FOREIGN KEY (random_occurrence_id) REFERENCES public.random_patrol_occurrences(id);


--
-- Name: patrol_logs patrol_logs_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_logs
    ADD CONSTRAINT patrol_logs_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: patrol_points patrol_points_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_points
    ADD CONSTRAINT patrol_points_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;


--
-- Name: patrol_scans patrol_scans_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_scans
    ADD CONSTRAINT patrol_scans_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id) ON DELETE SET NULL;


--
-- Name: patrol_scans patrol_scans_patrol_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_scans
    ADD CONSTRAINT patrol_scans_patrol_point_id_fkey FOREIGN KEY (patrol_point_id) REFERENCES public.patrol_points(id) ON DELETE SET NULL;


--
-- Name: patrol_scans patrol_scans_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_scans
    ADD CONSTRAINT patrol_scans_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE SET NULL;


--
-- Name: patrol_schedules patrol_schedules_patrol_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_schedules
    ADD CONSTRAINT patrol_schedules_patrol_point_id_fkey FOREIGN KEY (patrol_point_id) REFERENCES public.patrol_points(id) ON DELETE CASCADE;


--
-- Name: patrol_schedules patrol_schedules_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.patrol_schedules
    ADD CONSTRAINT patrol_schedules_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE CASCADE;


--
-- Name: pwa_installations pwa_installations_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_installations
    ADD CONSTRAINT pwa_installations_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE CASCADE;


--
-- Name: pwa_installations pwa_installations_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_installations
    ADD CONSTRAINT pwa_installations_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: pwa_runtime_logs pwa_runtime_logs_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_runtime_logs
    ADD CONSTRAINT pwa_runtime_logs_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id) ON DELETE CASCADE;


--
-- Name: pwa_runtime_logs pwa_runtime_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pwa_runtime_logs
    ADD CONSTRAINT pwa_runtime_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: random_patrol_configuration_history random_patrol_configuration_history_admin_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configuration_history
    ADD CONSTRAINT random_patrol_configuration_history_admin_user_id_fkey FOREIGN KEY (admin_user_id) REFERENCES public.users(id);


--
-- Name: random_patrol_configuration_history random_patrol_configuration_history_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configuration_history
    ADD CONSTRAINT random_patrol_configuration_history_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: random_patrol_configuration_history random_patrol_configuration_history_patrol_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configuration_history
    ADD CONSTRAINT random_patrol_configuration_history_patrol_point_id_fkey FOREIGN KEY (patrol_point_id) REFERENCES public.patrol_points(id);


--
-- Name: random_patrol_configuration_history random_patrol_configuration_history_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configuration_history
    ADD CONSTRAINT random_patrol_configuration_history_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: random_patrol_configurations random_patrol_configurations_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations
    ADD CONSTRAINT random_patrol_configurations_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: random_patrol_configurations random_patrol_configurations_patrol_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations
    ADD CONSTRAINT random_patrol_configurations_patrol_point_id_fkey FOREIGN KEY (patrol_point_id) REFERENCES public.patrol_points(id);


--
-- Name: random_patrol_configurations random_patrol_configurations_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations
    ADD CONSTRAINT random_patrol_configurations_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: random_patrol_configurations random_patrol_configurations_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_configurations
    ADD CONSTRAINT random_patrol_configurations_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.users(id);


--
-- Name: random_patrol_days random_patrol_days_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_days
    ADD CONSTRAINT random_patrol_days_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: random_patrol_days random_patrol_days_patrol_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_days
    ADD CONSTRAINT random_patrol_days_patrol_point_id_fkey FOREIGN KEY (patrol_point_id) REFERENCES public.patrol_points(id);


--
-- Name: random_patrol_days random_patrol_days_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_days
    ADD CONSTRAINT random_patrol_days_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: random_patrol_occurrences random_patrol_occurrences_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrences_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: random_patrol_occurrences random_patrol_occurrences_patrol_point_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrences_patrol_point_id_fkey FOREIGN KEY (patrol_point_id) REFERENCES public.patrol_points(id);


--
-- Name: random_patrol_occurrences random_patrol_occurrences_random_patrol_day_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrences_random_patrol_day_id_fkey FOREIGN KEY (random_patrol_day_id) REFERENCES public.random_patrol_days(id);


--
-- Name: random_patrol_occurrences random_patrol_occurrences_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.random_patrol_occurrences
    ADD CONSTRAINT random_patrol_occurrences_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: scheduled_shift_sessions scheduled_shift_sessions_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shift_sessions
    ADD CONSTRAINT scheduled_shift_sessions_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: scheduled_shift_sessions scheduled_shift_sessions_guard_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shift_sessions
    ADD CONSTRAINT scheduled_shift_sessions_guard_session_id_fkey FOREIGN KEY (guard_session_id) REFERENCES public.guard_sessions(id) ON DELETE CASCADE;


--
-- Name: scheduled_shift_sessions scheduled_shift_sessions_scheduled_shift_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shift_sessions
    ADD CONSTRAINT scheduled_shift_sessions_scheduled_shift_id_fkey FOREIGN KEY (scheduled_shift_id) REFERENCES public.scheduled_shifts(id) ON DELETE CASCADE;


--
-- Name: scheduled_shifts scheduled_shifts_guard_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shifts
    ADD CONSTRAINT scheduled_shifts_guard_id_fkey FOREIGN KEY (guard_id) REFERENCES public.guards(id);


--
-- Name: scheduled_shifts scheduled_shifts_guard_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shifts
    ADD CONSTRAINT scheduled_shifts_guard_session_id_fkey FOREIGN KEY (guard_session_id) REFERENCES public.guard_sessions(id);


--
-- Name: scheduled_shifts scheduled_shifts_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_shifts
    ADD CONSTRAINT scheduled_shifts_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_ass_version_id_source_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_ass_version_id_source_scope_id_fkey FOREIGN KEY (version_id, source_scope_id) REFERENCES public.incident_questionnaire_versions(id, scope_id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_assignment_scope_id_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_assignment_scope_id_company_id_fkey FOREIGN KEY (scope_id, company_id) REFERENCES public.incident_questionnaire_scopes(id, company_id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_assignments_scope_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_assignments_scope_id_fkey FOREIGN KEY (scope_id) REFERENCES public.incident_questionnaire_scopes(id);


--
-- Name: site_incident_questionnaire_assignments site_incident_questionnaire_assignments_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.site_incident_questionnaire_assignments
    ADD CONSTRAINT site_incident_questionnaire_assignments_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id);


--
-- Name: sites sites_active_changed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_active_changed_by_fkey FOREIGN KEY (active_changed_by) REFERENCES public.users(id);


--
-- Name: sites sites_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- Name: system_owner_tenant_access_audit system_owner_tenant_access_audit_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_owner_tenant_access_audit
    ADD CONSTRAINT system_owner_tenant_access_audit_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


--
-- Name: user_dashboard_roles user_dashboard_roles_assigned_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_roles
    ADD CONSTRAINT user_dashboard_roles_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES public.users(id);


--
-- Name: user_dashboard_roles user_dashboard_roles_role_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_roles
    ADD CONSTRAINT user_dashboard_roles_role_id_fkey FOREIGN KEY (role_id) REFERENCES public.dashboard_roles(id);


--
-- Name: user_dashboard_roles user_dashboard_roles_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_roles
    ADD CONSTRAINT user_dashboard_roles_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: users users_company_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_company_id_fkey FOREIGN KEY (company_id) REFERENCES public.companies(id);


--
-- PostgreSQL database dump complete
--


