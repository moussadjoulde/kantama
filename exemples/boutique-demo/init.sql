-- Données de la boutique démo (exécuté une seule fois, à la création de la base).
create table produits (id serial primary key, nom text not null, prix_gnf integer not null);
create table paniers (id serial primary key, cree_le timestamptz not null default now());
insert into produits (nom, prix_gnf) values ('Sac de riz 25 kg', 350000), ('Huile 5 L', 120000), ('Savon (lot de 6)', 30000);
insert into paniers (cree_le) values (now() - interval '45 days'), (now() - interval '40 days'), (now() - interval '2 days');
