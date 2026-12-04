--
-- PostgreSQL database cluster dump
--

\restrict AtLyC3yEOAD2X5hb5JiuJ0E2tIzaduYCGuve9VXMPKTafmcEhKP8KKimWWAZ3If

SET default_transaction_read_only = off;

SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;

--
-- Roles
--

CREATE ROLE aimuza;
ALTER ROLE aimuza WITH SUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;
CREATE ROLE aimuza_gateway;
ALTER ROLE aimuza_gateway WITH NOSUPERUSER NOINHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE anon;
ALTER ROLE anon WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE authenticated;
ALTER ROLE authenticated WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE service_role;
ALTER ROLE service_role WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB NOLOGIN NOREPLICATION BYPASSRLS;

--
-- User Configurations
--


--
-- Role memberships
--

GRANT anon TO aimuza_gateway GRANTED BY aimuza;
GRANT authenticated TO aimuza_gateway GRANTED BY aimuza;
GRANT service_role TO aimuza_gateway GRANTED BY aimuza;




\unrestrict AtLyC3yEOAD2X5hb5JiuJ0E2tIzaduYCGuve9VXMPKTafmcEhKP8KKimWWAZ3If

--
-- PostgreSQL database cluster dump complete
--

