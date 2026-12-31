package sauvegardes

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// S3 : client minimal d'un stockage compatible S3 (signature AWS v4, adressage par chemin) — dépôt, taille,
// retrait d'un objet. Assez pour R2, Hetzner Object Storage, Backblaze B2, Scaleway, MinIO et AWS.
// Le corps n'est pas signé (UNSIGNED-PAYLOAD, sur HTTPS) : le fichier déposé est déjà chiffré et authentifié,
// et sa taille relue après le dépôt.
type S3 struct {
	Endpoint   string // https://hôte
	Region     string
	Bucket     string
	AccessKey  string
	Secret     string
	Client     *http.Client
	Maintenant func() time.Time
}

// TailleMaxDepot : un dépôt en un seul PUT est limité à 5 Gio par S3.
const TailleMaxDepot = 5 << 30

const corpsNonSigne = "UNSIGNED-PAYLOAD"

func (s *S3) client() *http.Client {
	if s.Client != nil {
		return s.Client
	}
	return &http.Client{Timeout: 30 * time.Minute}
}

func (s *S3) maintenant() time.Time {
	if s.Maintenant != nil {
		return s.Maintenant()
	}
	return time.Now()
}

// encoder : encodage d'un segment de chemin selon S3 (tout sauf A-Z a-z 0-9 - _ . ~).
func encoder(seg string) string {
	var b strings.Builder
	for _, c := range []byte(seg) {
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func (s *S3) chemin(cle string) string {
	segs := []string{encoder(s.Bucket)}
	for _, x := range strings.Split(cle, "/") {
		segs = append(segs, encoder(x))
	}
	return "/" + strings.Join(segs, "/")
}

func hmacSHA256(cle []byte, s string) []byte {
	m := hmac.New(sha256.New, cle)
	m.Write([]byte(s))
	return m.Sum(nil)
}

// signer ajoute x-amz-date, x-amz-content-sha256 et Authorization (AWS4-HMAC-SHA256).
func (s *S3) signer(req *http.Request, corps string) {
	t := s.maintenant().UTC()
	date, jour := t.Format("20060102T150405Z"), t.Format("20060102")
	req.Header.Set("x-amz-date", date)
	req.Header.Set("x-amz-content-sha256", corps)
	noms := []string{"host", "x-amz-content-sha256", "x-amz-date"}
	valeurs := map[string]string{"host": req.URL.Host, "x-amz-content-sha256": corps, "x-amz-date": date}
	if v := req.Header.Get("Content-Type"); v != "" {
		noms, valeurs["content-type"] = append(noms, "content-type"), v
	}
	sort.Strings(noms)
	var entetes strings.Builder
	for _, n := range noms {
		entetes.WriteString(n + ":" + strings.TrimSpace(valeurs[n]) + "\n")
	}
	signes := strings.Join(noms, ";")
	q := req.URL.Query()
	cles := make([]string, 0, len(q))
	for k := range q {
		cles = append(cles, k)
	}
	sort.Strings(cles)
	var requete []string
	for _, k := range cles {
		for _, v := range q[k] {
			requete = append(requete, encoder(k)+"="+encoder(v))
		}
	}
	canonique := strings.Join([]string{req.Method, req.URL.EscapedPath(), strings.Join(requete, "&"), entetes.String(), signes, corps}, "\n")
	portee := jour + "/" + s.Region + "/s3/aws4_request"
	h := sha256.Sum256([]byte(canonique))
	aSigner := "AWS4-HMAC-SHA256\n" + date + "\n" + portee + "\n" + hex.EncodeToString(h[:])
	k := hmacSHA256([]byte("AWS4"+s.Secret), jour)
	k = hmacSHA256(k, s.Region)
	k = hmacSHA256(k, "s3")
	k = hmacSHA256(k, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(k, aSigner))
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential="+s.AccessKey+"/"+portee+", SignedHeaders="+signes+", Signature="+sig)
}

func (s *S3) requete(ctx context.Context, methode, cle string, requete url.Values, corps io.Reader, taille int64) (*http.Response, error) {
	adresse := strings.TrimRight(s.Endpoint, "/") + s.chemin(cle)
	if q := requete.Encode(); q != "" {
		adresse += "?" + q
	}
	req, err := http.NewRequestWithContext(ctx, methode, adresse, corps)
	if err != nil {
		return nil, err
	}
	if corps != nil {
		req.ContentLength = taille
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	s.signer(req, corpsNonSigne)
	return s.client().Do(req)
}

// erreurS3 : message lisible d'une réponse en échec (code S3, jamais le corps entier).
func erreurS3(r *http.Response, quoi string) error {
	var e struct {
		Code    string `xml:"Code"`
		Message string `xml:"Message"`
	}
	data, _ := io.ReadAll(io.LimitReader(r.Body, 8<<10))
	_ = xml.Unmarshal(data, &e)
	switch {
	case r.StatusCode == http.StatusForbidden || e.Code == "SignatureDoesNotMatch" || e.Code == "InvalidAccessKeyId":
		return fmt.Errorf("%s refusé par le stockage (%d %s) : vérifiez access_key_id et la clé secrète", quoi, r.StatusCode, e.Code)
	case e.Code == "NoSuchBucket":
		return fmt.Errorf("%s : le bucket n'existe pas (NoSuchBucket)", quoi)
	case e.Code != "":
		return fmt.Errorf("%s : %d %s", quoi, r.StatusCode, e.Code)
	}
	return fmt.Errorf("%s : réponse %d du stockage", quoi, r.StatusCode)
}

// Deposer envoie `taille` octets lus dans `corps` sous la clé `cle`.
func (s *S3) Deposer(ctx context.Context, cle string, corps io.Reader, taille int64) error {
	if taille > TailleMaxDepot {
		return fmt.Errorf("copie de %s : au-delà de 5 Gio, non prise en charge par un seul dépôt", Taille(taille))
	}
	r, err := s.requete(ctx, http.MethodPut, cle, nil, corps, taille)
	if err != nil {
		return fmt.Errorf("dépôt : %w", err)
	}
	defer r.Body.Close()
	if r.StatusCode/100 != 2 {
		return erreurS3(r, "dépôt")
	}
	return nil
}

// TailleObjet : taille de l'objet déposé (HEAD), pour vérifier qu'il est entier.
func (s *S3) TailleObjet(ctx context.Context, cle string) (int64, error) {
	r, err := s.requete(ctx, http.MethodHead, cle, nil, nil, 0)
	if err != nil {
		return 0, fmt.Errorf("vérification : %w", err)
	}
	defer r.Body.Close()
	if r.StatusCode == http.StatusNotFound {
		return 0, fmt.Errorf("vérification : objet absent du bucket")
	}
	if r.StatusCode/100 != 2 {
		return 0, erreurS3(r, "vérification")
	}
	return strconv.ParseInt(r.Header.Get("Content-Length"), 10, 64)
}

// Retirer efface l'objet (absent : rien à faire).
func (s *S3) Retirer(ctx context.Context, cle string) error {
	r, err := s.requete(ctx, http.MethodDelete, cle, nil, nil, 0)
	if err != nil {
		return fmt.Errorf("retrait : %w", err)
	}
	defer r.Body.Close()
	if r.StatusCode/100 != 2 && r.StatusCode != http.StatusNotFound {
		return erreurS3(r, "retrait")
	}
	return nil
}
